import type { DelegationLink, Transport } from '../../../lib/transport.ts';
import type { Target } from '../../dispatch/targets.ts';
import { newClientId } from '../shared/format.ts';
import { canReceive, canStop } from './linked.ts';

// 仅留在本次确认界面。来源主机不接收目标上的正文、身份信息或凭据。
export type ReviewedStop = {
  link: DelegationLink;
  target: Target;
  taskId: string;
  attemptId: string;
  title: string;
};

function available(source: Transport, target: Target) {
  return source.connectionState === 'online' && source.supports('thread.stop') &&
    source.supports('delegation.link') && source.supports('delegation.list') && canReceive(target);
}

async function inspect(source: Transport, link: DelegationLink, target: Target): Promise<ReviewedStop | undefined> {
  if (!available(source, target) || target.id !== link.environmentId) return;
  const result = await target.client.call('delegation.lookupLink', {
    id: link.id, environmentId: link.environmentId, threadId: link.targetThreadId, action: 'check',
  });
  if (!available(source, target) || result.state !== 'found' || !canStop(result)) return;
  const { taskId, parentThreadId, attempts, title } = result.task;
  if (parentThreadId !== link.targetThreadId) return;
  return { link, target, taskId, attemptId: attempts[0]!.id, title };
}

// 只由用户打开停止确认时调用。旧的停止请求留给单项核对，不随之后的一次操作重发。
export async function prepareStops(source: Transport, parent: string, links: DelegationLink[], hosts: Target[]) {
  const pending = links.filter(l => l.threadId === parent && l.state === 'unverified');
  const checks = await Promise.all(pending.map(async link => {
    const host = hosts.find(h => h.id === link.environmentId);
    if (host) return inspect(source, link, host).catch(() => undefined);
  }));
  return checks.filter((item): item is ReviewedStop => !!item);
}

// 返回目标明确受理的停止请求数，并不表示进程已经退出。未获来源回执时不继续。
export async function stopFamily(
  source: Transport, parent: string, reviewed: ReviewedStop[], stopHere: () => Promise<string | undefined>,
) {
  if (!reviewed.length) return await stopHere() === parent ? 0 : undefined;
  const disconnected = new Set<Transport>();
  const clients = new Set([source, ...reviewed.map(r => r.target.client)]);
  const release = [...clients].map(client => client.subscribe(event => {
    if (event.type === 'connection.health' && event.state !== 'online') disconnected.add(client);
  }));
  let accepted = false;
  try {
    if (await stopHere() !== parent) return;
    accepted = true;
    if (disconnected.has(source) || !source.supports('delegation.link') || source.connectionState !== 'online') return 0;
    const { links } = await source.call('delegation.list', { threadId: parent });
    const results = await Promise.allSettled(reviewed.map(async ({ link, target, taskId, attemptId, title }) => {
      const current = () => !disconnected.has(source) && !disconnected.has(target.client) && available(source, target);
      if (!current() || !links?.some(row => row.threadId === parent && row.id === link.id &&
          row.environmentId === link.environmentId && row.targetThreadId === link.targetThreadId && row.state === 'stopRequested')) return false;
      const check = await inspect(source, link, target);
      if (!current() || !check || check.taskId !== taskId || check.attemptId !== attemptId || check.title !== title) return false;
      const result = await target.client.call('delegation.control', {
        action: 'stop', threadId: link.targetThreadId, taskId, attemptId, commandId: newClientId(),
      });
      return result.task.taskId === taskId && result.task.attempts[0]?.id === attemptId;
    }));
    return results.filter(r => r.status === 'fulfilled' && r.value).length;
  } catch {
    // 断开、撤权或没有查到落盘证据时，不依据先前的确认继续或重试。
    return accepted ? 0 : undefined;
  } finally {
    release.forEach(unsubscribe => unsubscribe());
  }
}
