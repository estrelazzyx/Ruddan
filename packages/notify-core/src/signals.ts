/**
 * 从契约的线上形状转出 Signal。
 *
 * 两套来源，按类别各选一套，不要对同一类别同时用：
 * - 审批与提问：用收件箱的条目（signalFromInboxEntry），它带待办标识，点通知能直达卡片。
 *   线程事件里的 permission.request 与 question 是备选，给收件箱还没接上的服务端用。
 * - 就绪、失败、额度：用线程事件（signalFromThreadEvent）。
 */
import type { InboxEntry, ThreadEvent } from '@marina/contracts';
import type { NotificationKind, Signal } from './types.ts';

/** 收件箱的五类里，waiting（等待超时升级来的）不在通知的五类之内，所以不通知。 */
const FROM_INBOX_KIND: Partial<Record<InboxEntry['kind'], NotificationKind>> = {
  approval: 'approval',
  question: 'question',
  review: 'ready',
  failed: 'failed',
};

export function signalFromInboxEntry(entry: InboxEntry): Signal | null {
  const kind = FROM_INBOX_KIND[entry.kind];
  if (kind === undefined) return null;
  const requestId = entry.requestId ?? null;
  return {
    kind,
    key: `${kind}:${entry.threadId}:${requestId ?? entry.id}`,
    threadId: entry.threadId,
    itemId: entry.id,
    requestId,
    at: entry.createdAt,
    environmentId: entry.environmentId,
    threadTitle: entry.threadTitle,
    projectRoot: entry.projectRoot,
    summary: entry.summary,
  };
}

export interface ThreadEventContext {
  environmentId: string;
  threadTitle?: string | null;
  projectRoot?: string | null;
}

/** 线程标题等摘要信息不在线程事件里，由调用方从线程列表带上；带不上就是 null。 */
export function signalFromThreadEvent(event: ThreadEvent, context: ThreadEventContext): Signal | null {
  const payload = event.payload;
  const base = {
    threadId: event.threadId,
    itemId: null as string | null,
    requestId: null as string | null,
    at: event.at,
    environmentId: context.environmentId,
    threadTitle: context.threadTitle ?? null,
    projectRoot: context.projectRoot ?? null,
    summary: null,
  };
  if (payload.type === 'thread.state') {
    if (payload.restoredFromWait) return null;
    // 就绪与「就绪但验证失败」都算就绪：都是这一轮做完了、等人来看。
    // 内核目前还没有产生 ready 状态（协同板第 25 节）：一轮做完是 idle 加原因 turn:completed，
    // 收件箱也是按它判定「待审查」的。两种写法都认，免得对着现在的服务端「线程就绪」一声不响。
    const finished =
      payload.status === 'ready' ||
      payload.status === 'readyUnverified' ||
      (payload.status === 'idle' && payload.reason === 'turn:completed');
    if (finished) {
      return { ...base, kind: 'ready', key: `ready:${event.threadId}:${event.seq}` };
    }
    if (payload.status === 'failed') {
      return { ...base, kind: 'failed', key: `failed:${event.threadId}:${event.seq}` };
    }
    return null;
  }
  if (payload.type === 'rate.limited') {
    // 重置时间相同的限流是同一件事：提供方反复重试时只提醒一次（FR-NTF-06）。
    const resetAt = payload.resetAt === null ? `seq${event.seq}` : String(payload.resetAt);
    return { ...base, kind: 'quota', key: `quota:${event.threadId}:${resetAt}` };
  }
  if (payload.type === 'permission.request') {
    return { ...base, kind: 'approval', key: `approval:${event.threadId}:${payload.requestId}`, requestId: payload.requestId };
  }
  if (payload.type === 'question') {
    return { ...base, kind: 'question', key: `question:${event.threadId}:${payload.requestId}`, requestId: payload.requestId };
  }
  return null;
}

/** 线程事件里表示「这件事已经办完」的：inbox.resolved。用来把队列里的记录标成已解决。 */
export function resolutionFromThreadEvent(
  event: ThreadEvent,
): { threadId: string; itemId: string | null; requestId: string | null } | null {
  if (event.payload.type !== 'inbox.resolved') return null;
  return { threadId: event.threadId, itemId: event.payload.itemId, requestId: event.payload.requestId };
}
