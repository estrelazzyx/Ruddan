import type { DelegationLink, DelegateTaskInput, LinkConclusion, LinkLookup, ProjectInfo, ThreadSummary, Transport } from '../../../lib/transport.ts';
import type { Target } from '../../dispatch/targets.ts';

export type TaskInput = Omit<DelegateTaskInput, 'linked' | 'threadId' | 'commandId'>;
export type Destination = { target: Target; thread: ThreadSummary; project: ProjectInfo };
export const activeLink = (link: DelegationLink) => link.state === 'unverified' || link.state === 'stopRequested';

export function canReceive(target: Target) {
  const { client } = target;
  return !target.primary && target.status() === 'online' && client.supports('delegation.lookupLink') &&
    client.supports('delegation.list') && client.supports('delegation.create') && client.supports('delegation.control') &&
    client.supports('thread.list');
}

export function regular(thread: ThreadSummary, project: ProjectInfo, target: Target) {
  return thread.environmentId === target.id && thread.projectId === project.id && !thread.sideOf && !thread.delegatedFrom && !thread.isArchived &&
    thread.provider.capabilities.output === 'structured' && !(thread.workspace === 'worktree' && thread.branch === null);
}

// 只认这次跨环境操作的第一次尝试，后续重试属于目标环境的另一次人工操作。
export function receipt(lookup: LinkLookup): LinkConclusion | undefined {
  if (lookup.state === 'withdrawn') return { state: 'withdrawn' };
  if (lookup.state !== 'found') return;
  const { task } = lookup;
  const first = task.attempts[0];
  if (first?.n !== 1 || first.id !== task.taskId + ':1' || first.unproven || first.endedAt == null) return;
  const state = first.state;
  if (state !== 'completed' && state !== 'failed' && state !== 'stopped') return;
  if (task.attempts.length === 1 && (task.waitingForCheckpoint || task.state === 'unknown')) return;
  return { state, taskId: task.taskId, attemptId: first.id };
}

export function canStop(lookup: LinkLookup) {
  if (lookup.state !== 'found') return false;
  const { task } = lookup;
  const first = task.attempts[0];
  return task.attempts.length === 1 && first?.n === 1 && first.id === task.taskId + ':1' &&
    !first.unproven && first.endedAt === null && !task.waitingForCheckpoint &&
    (task.state === 'starting' || task.state === 'running' || task.state === 'waiting');
}

export function linkId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

// 提交前复核选择。只有浏览器同时持有两端当前授权，服务之间从不交换会话。
export async function submitLinked(
  source: Transport, parent: string, destination: Destination, input: TaskInput, id: string,
  current: () => boolean,
) {
  const { target, project, thread } = destination;
  const online = () => current() && source.connectionState === 'online' && source.supports('delegation.link') && canReceive(target);
  if (!online()) return 'changed';
  const [catalog, remote, listing] = await Promise.all([
    target.client.call('project.list', {}),
    target.client.call('thread.get', { threadId: thread.id }),
    target.client.call('delegation.list', { threadId: thread.id }),
  ]);
  if (!online() || !catalog.projects.some(p => p.id === project.id && p.root === project.root) ||
      remote.thread.id !== thread.id || remote.thread.title !== thread.title || !regular(remote.thread, project, target) ||
      !listing.links || listing.createBlocked) return 'changed';
  const { fresh, link } = await source.call('delegation.link', {
    threadId: parent, id, action: 'reserve', environmentId: target.id, targetThreadId: thread.id,
  });
  if (!fresh || !online() || link.state !== 'unverified') return 'check';
  // 另一台设备可能在登记时已停止父对话。恢复后只能核对，不根据旧预约补发。
  const state = await source.call('delegation.list', { threadId: parent });
  if (!online() || !state.links?.some(row => row.id === id && row.state === 'unverified' &&
      row.targetThreadId === thread.id && row.environmentId === target.id)) return 'check';
  await target.client.call('delegation.create', {
    ...input, threadId: thread.id, commandId: 'rd-linked-' + id,
    linked: { environmentId: target.id, projectId: project.id },
  });
  return 'accepted';
}
