import type { ThreadSummary } from '../../../lib/transport.ts';

type Summary = Pick<ThreadSummary, 'isArchived' | 'openInboxCount' | 'status' | 'statusReason'>;

/** 同一对话只进入一个活动分组。置顶只影响顺序，不改变运行状态。 */
export function activity(thread: Summary) {
  if (thread.isArchived) return 'archivedBadge';
  if (thread.openInboxCount > 0 || thread.status === 'failed') return 'needsAction';
  if (thread.status === 'running' || thread.status === 'waiting' ||
      thread.statusReason === 'background:running' || thread.statusReason === 'verify:running') return 'working';
  return 'idle';
}

export function chatOrder(a: ThreadSummary, b: ThreadSummary) {
  return Number(b.isPinned) - Number(a.isPinned) || b.updatedAt - a.updatedAt;
}
