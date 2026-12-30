/**
 * 本机通知的规则（FR-NTF-01、06、09）：哪类待办对应哪类通知、免打扰时段、按类型的开关、一分钟内同类合并。
 * 都是纯函数，不碰浏览器，可以直接用 node:test 测。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { Notice, InboxEntry, InboxKind, NotificationKind, QuietHours } from '../../lib/transport.ts';

/** 收件箱里的一类待办对应哪一类通知。“待审查”和“就绪待查看”都是线程可以看了。 */
export function notificationKindOf(kind: InboxKind): NotificationKind {
  switch (kind) {
    case 'approval':
      return 'approval';
    case 'question':
      return 'question';
    case 'failed':
      return 'failed';
    default:
      return 'ready';
  }
}

export interface NotifyPolicy {
  enabled: boolean;
  kinds: Record<NotificationKind, boolean>;
  privacyMode: boolean;
  quietHours: QuietHours;
}

const clockMinutes = (value: string): number => {
  const [hour = 0, minute = 0] = value.split(':').map(Number);
  return hour * 60 + minute;
};

/** 这一刻在不在免打扰时段里。时段可以跨过午夜（22:00–08:00）；起止相同算空时段，不打扰任何人。 */
export function inQuietHours(hours: QuietHours, at: Date): boolean {
  if (!hours.enabled) return false;
  const start = clockMinutes(hours.start);
  const end = clockMinutes(hours.end);
  if (start === end) return false;
  const now = at.getHours() * 60 + at.getMinutes();
  return start < end ? now >= start && now < end : now >= start || now < end;
}

export function shouldNotify(policy: NotifyPolicy, kind: NotificationKind, at: Date): boolean {
  return policy.enabled && policy.kinds[kind] && !inQuietHours(policy.quietHours, at);
}

/** 同类合并的窗口（FR-NTF-09）：一分钟。 */
export const MERGE_WINDOW_MS = 60_000;

/** 某一类通知上一次是什么时候发的、已经合并了几条。 */
export interface KindWindow {
  count: number;
  shownAt: number;
}

export type MergeState = Readonly<Partial<Record<NotificationKind, KindWindow>>>;

export interface MergeDecision {
  /** true：另发一条新的；false：并进一分钟之内已经发出去的那一条。 */
  fresh: boolean;
  /** 这一条通知到此刻一共代表了几件事。 */
  count: number;
  state: MergeState;
}

/**
 * 新来一件事，决定是另发一条还是并进已有的那条。窗口从上一次“另发”算起，
 * 所以合并进来的事不会把窗口一直往后拖；时钟往回走了（系统对时）也当是新的一条。
 */
export function mergeNotice(state: MergeState, kind: NotificationKind, now: number, windowMs: number = MERGE_WINDOW_MS): MergeDecision {
  const previous = state[kind];
  if (previous !== undefined && now >= previous.shownAt && now - previous.shownAt < windowMs) {
    const count = previous.count + 1;
    return { fresh: false, count, state: { ...state, [kind]: { count, shownAt: previous.shownAt } } };
  }
  return { fresh: true, count: 1, state: { ...state, [kind]: { count: 1, shownAt: now } } };
}

/** 点开通知去哪儿：待办所在的线程；要审查的去审查页（FR-NTF-09 的“直达”）。 */
export function targetOf(item: Pick<InboxEntry, 'kind' | 'threadId'> & { id?: string }): string {
  if (item.id && item.kind !== 'review') return '/inbox?item=' + encodeURIComponent(item.id);
  return (item.kind === 'review' ? '/review/' : '/threads/') + encodeURIComponent(item.threadId);
}

/** 通知的来源由已连接的主机决定，不从线程标题、待办编号或当前筛选推断。 */
export function noticePath(path: string, environmentId?: string): string {
  if (!environmentId) return path;
  return path + (path.includes('?') ? '&' : '?') + 'env=' + encodeURIComponent(environmentId);
}

export function noticeTarget(row: Notice, environmentId?: string) {
  const id = encodeURIComponent(row.threadId);
  if (row.state === 'resolved' || !row.itemId) return noticePath('/threads/' + id, environmentId);
  if (row.kind === 'ready') return noticePath('/review/' + id, environmentId);
  return noticePath('/inbox?item=' + encodeURIComponent(row.itemId), environmentId);
}

export interface QueueHint {
  after: number; kind: NotificationKind; count: number;
  /** 仅非连续批次需要相对位置。即使其他记录也属同类，不在这次提醒内就不能标为已读。 */
  offsets?: number[];
}

export function noticeBatch(hint: QueueHint, cursor?: number) {
  const after = cursor ?? hint.after;
  const end = hint.after + (hint.offsets?.at(-1) ?? hint.count);
  const positions = hint.offsets && new Set(hint.offsets);
  return {
    params: { after, before: end + 1, limit: Math.min(30, end - after) },
    includes: (row: Notice) => row.kind === hint.kind && row.revision > after && row.revision <= end &&
      (!positions || positions.has(row.revision - hint.after)),
    next(last: number) {
      if (!hint.offsets) return last < end ? last : undefined;
      const offset = hint.offsets.find(n => hint.after + n > last);
      return offset ? hint.after + offset - 1 : undefined;
    },
  };
}

/** 仅用服务端队列位置、类别和数量定位；无有效提示时展示普通历史。 */
export function queueHint(query: URLSearchParams): QueueHint | null {
  const after = query.get('after');
  const kind = query.get('kind');
  const count = query.get('count');
  if (!after || !/^\d+$/.test(after) || !Number.isSafeInteger(+after) || +after >= Number.MAX_SAFE_INTEGER ||
    !count || !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(+count)) return null;
  if (kind !== 'approval' && kind !== 'question' && kind !== 'ready' && kind !== 'failed' && kind !== 'quota') return null;
  const encoded = query.get('offsets');
  if (encoded !== null) {
    if (encoded.length > 1024 || !/^1(?:\.[1-9]\d*)+$/.test(encoded)) return null;
    const offsets = encoded.split('.').map(Number);
    if (offsets.length !== +count || offsets.some((n, i) => i > 0 && n <= offsets[i - 1]!) ||
      !Number.isSafeInteger(+after + offsets.at(-1)! + 1)) return null;
    return { after: +after, kind, count: +count, offsets };
  }
  return Number.isSafeInteger(+after + +count + 1) ? { after: +after, kind, count: +count } : null;
}
