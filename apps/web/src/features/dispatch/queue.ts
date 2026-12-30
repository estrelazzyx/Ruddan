import { OfflineDispatcher, type DispatchRequest } from '@marina/delegation-core/offline';
import type { Target, Choice } from './targets.ts';

// 一经准备写入就锁定目的地。只有收到发送回执才清除正文，保留可返回的对话入口。
export interface Job {
  id: string;
  revision: number;
  target: string;
  at: number;
  prompt: string;
  choice: Choice | null;
  state: 'queued' | 'locked' | 'sent';
  threadId?: string;
  /** 临时连接的任务不可写入 IndexedDB。 */
  temporary?: boolean;
}

export type Problem = 'stale' | 'unavailable' | 'changed' | 'earlier' | 'invalid' | 'storage' | 'receipt' | 'full';
export class DispatchError extends Error {
  constructor(code: Problem) { super(code); this.code = code; }
  readonly code: Problem;
}

const keyPart = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
function validChoice(choice: Choice) {
  return choice && keyPart(choice.project) && keyPart(choice.root) && choice.agent &&
    keyPart(choice.agent.driver) && (choice.agent.instance === null || keyPart(choice.agent.instance)) &&
    typeof choice.agent.label === 'string';
}

// 不从损坏的记录推断目标、补全目录或重建新编号。保留整笔原记录，避免静默丢失另一项任务。
export function validateJobs(value: unknown): asserts value is Job[] {
  if (!Array.isArray(value) || value.length > 70) throw new DispatchError('storage');
  const ids = new Set<string>();
  for (const row of value as Job[]) {
    if (!row || !keyPart(row.id) || !/^[\w-]{1,80}$/.test(row.id) || ids.has(row.id) ||
        !Number.isSafeInteger(row.revision) || row.revision < 0 || !Number.isSafeInteger(row.at) ||
        !keyPart(row.target) || !['queued', 'locked', 'sent'].includes(row.state) ||
        (row.temporary !== undefined && typeof row.temporary !== 'boolean') ||
        (row.threadId !== undefined && !keyPart(row.threadId)) ||
        (row.choice !== null && !validChoice(row.choice)) ||
        (row.state === 'sent' ? (!row.threadId || row.prompt !== '' || row.choice !== null) :
          (!keyPart(row.prompt) || row.prompt.length > 60_000 ||
            (row.state === 'locked' ? !row.choice : !!row.threadId)))) throw new DispatchError('storage');
    ids.add(row.id);
  }
}

export function current(list: readonly Job[], expected: Job): Job {
  const job = list.find(row => row.id === expected.id);
  if (!job || job.revision !== expected.revision || job.target !== expected.target) throw new DispatchError('stale');
  return job;
}

export function destination(targets: readonly Target[], key: string): Target {
  const target = targets.find(t => t.key === key);
  if (!target || target.status() === 'unavailable') throw new DispatchError('unavailable');
  return target;
}

// OfflineDispatcher 管理未交付任务的顺序。环境键包含配对标识，重配不能恢复旧授权。
// 未指定目录时只存“待选择”，永远不会把这个值当成真实项目发送。
const request = (job: Job): DispatchRequest => ({
  id: job.id, environmentId: job.target, projectId: job.choice?.project ?? 'unselected', prompt: job.prompt,
});

function dispatcher(list: readonly Job[], targets: readonly Target[]) {
  const queue = new OfflineDispatcher({
    isOnline: key => targets.some(t => t.key === key && t.status() === 'online'),
    alternativesFor: () => targets.map(t => t.key),
  });
  queue.restore(list.filter(item => item.state !== 'sent').map(request));
  return queue;
}

export function enqueue(list: Job[], targets: readonly Target[], item: Job) {
  const target = destination(targets, item.target);
  if (!item.prompt.trim() || item.prompt.length > 60_000 || item.state !== 'queued' || item.threadId ||
      !/^[\w-]{1,80}$/.test(item.id) || item.revision !== 0) throw new DispatchError('invalid');
  if (list.some(row => row.id === item.id)) throw new DispatchError('stale');
  if (list.filter(row => row.state !== 'sent').length >= 50) throw new DispatchError('full');
  const result = dispatcher(list, targets).dispatch(request(item));
  list.push({ ...item, ...(target.temporary && { temporary: true }) });
  return { online: target.status() === 'online', ready: result.status === 'sent',
    alternatives: result.status === 'queued' ? result.alternatives : [] };
}

export function firstFor(list: readonly Job[], job: Job) {
  return list.find(row => row.target === job.target && row.state !== 'sent')?.id === job.id;
}

// 改派与原队列移除是同一笔事务。用户必须在新环境重新选择项目和智能体。
export function reroute(list: Job[], targets: readonly Target[], expected: Job, to: string, choice: Choice, device: string) {
  const job = current(list, expected);
  if (!validChoice(choice)) throw new DispatchError('invalid');
  destination(targets, job.target);
  if (job.state !== 'queued' || !dispatcher(list, targets).reroute(job.id, job.target, to, { kind: 'human', deviceId: device })) {
    throw new DispatchError('unavailable');
  }
  const next: Job = { ...job, revision: job.revision + 1, target: to, choice, temporary: destination(targets, to).temporary };
  list.splice(list.indexOf(job), 1);
  list.push(next);
  return next;
}

export function discard(list: Job[], expected: Job) {
  list.splice(list.indexOf(current(list, expected)), 1);
}

type Progress = { state: 'locked'; choice: Choice } | { threadId: string } | { state: 'sent' };

export function replace(list: Job[], expected: Job, patch: Progress) {
  const item = current(list, expected);
  if (item.state === 'sent' || ('threadId' in patch
    ? item.state !== 'locked' || item.threadId || !keyPart(patch.threadId)
    : patch.state === 'sent' && !item.threadId)) throw new DispatchError('stale');
  const next: Job = { ...item, ...patch, revision: item.revision + 1 };
  if (next.state === 'sent') {
    next.prompt = '';
    next.choice = null;
  }
  list[list.indexOf(item)] = next;
  return next;
}
