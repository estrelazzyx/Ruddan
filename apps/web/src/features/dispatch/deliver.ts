import type { ThreadSummary } from '../../lib/transport.ts';
import { current, DispatchError, firstFor, replace, type Job } from './queue.ts';
import { agentKey, readCatalog, resolveChoice, type Choice, type Target } from './targets.ts';
import type { Outbox } from './storage.ts';

function online(target: Target) {
  if (target.status() !== 'online') throw new DispatchError('unavailable');
}

// 再取目标主机自己的项目与账号。只从当前白名单组装参数，不传递缓存中的命令。
export async function verifyChoice(target: Target, selected: Choice): Promise<Choice> {
  const fresh = await readCatalog(target);
  const choice = resolveChoice(fresh, selected);
  if (!choice) throw new DispatchError('changed');
  return choice;
}

function matches(thread: ThreadSummary, target: Target, choice: Choice) {
  return thread.environmentId === target.id && thread.projectId === choice.project && thread.cwd === choice.root &&
    thread.driverId === choice.agent.driver && thread.provider.instanceId === choice.agent.instance &&
    !thread.isArchived && thread.mode === 'supervised' && thread.workspace === 'root';
}

// 只由用户确认调用。每次写操作前先持久化目标与版本。重连、挂载、收到另一个标签页的消息都不触发此函数。
export async function deliver(box: Outbox, target: Target, expected: Job, selected: Choice) {
  if (expected.target !== target.key || expected.state === 'sent') throw new DispatchError('stale');
  const choice = await verifyChoice(target, selected);
  let job = await box.update(rows => {
    online(target);
    const row = current(rows, expected);
    if (!firstFor(rows, row)) throw new DispatchError('earlier');
    if (row.state === 'locked' && (!row.choice || row.choice.project !== choice.project ||
        row.choice.root !== choice.root || agentKey(row.choice.agent) !== agentKey(choice.agent))) {
      throw new DispatchError('changed');
    }
    if (!row.prompt.trim() || !/^[\w-]{1,80}$/.test(row.id)) throw new DispatchError('invalid');
    return replace(rows, row, { state: 'locked', choice });
  });
  const { client } = target;
  const createId = 'dispatch-create-' + job.id;
  const sendId = 'dispatch-send-' + job.id;
  if (!job.threadId) {
    online(target);
    const { driver, instance } = choice.agent;
    const result = await client.call('thread.create', {
      commandId: createId, projectRoot: choice.root, mode: 'supervised', worktree: 'root',
      ...(instance ? { providerInstanceId: instance } : { driverId: driver, command: [driver] }),
    });
    if (result.commandId !== createId || !result.thread.id || !matches(result.thread, target, choice)) {
      throw new DispatchError('receipt');
    }
    job = await box.update(rows => replace(rows, job, { threadId: result.thread.id }));
  }
  online(target);
  const threadId = job.threadId!;
  const { thread } = await client.call('thread.get', { threadId });
  if (thread.id !== threadId || !matches(thread, target, choice)) throw new DispatchError('changed');
  current(await box.read(), job);
  online(target);
  const receipt = await client.call('thread.send', { threadId, clientMessageId: sendId, text: job.prompt });
  if (!receipt.accepted || receipt.commandId !== sendId) throw new DispatchError('receipt');
  return box.update(rows => replace(rows, job, { state: 'sent' }));
}
