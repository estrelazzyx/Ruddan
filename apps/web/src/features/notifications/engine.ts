/**
 * 本机通知怎么发（FR-NTF-01、03、08、09）：收件箱里新出现的待办，按类型、按开关、避开免打扰时段发系统通知；
 * 一分钟内同类合并成一条；隐私模式下只写通用内容（线程标题不出现在通知里）。
 * 不依赖 React 与浏览器：取数、显示、此刻能不能发，都从外面注入，所以能用 node:test 测。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { InboxEntry, Notice, NotificationKind } from '../../lib/transport.ts';
import { mergeNotice, noticePath, noticeTarget, notificationKindOf, shouldNotify, targetOf, type KindWindow, type NotifyPolicy, type QueueHint } from './policy.ts';

/** 要显示的一条通知。同一个 tag 的通知只占一个位置，后一条替换前一条。 */
export interface LocalNotice {
  tag: string;
  title: string;
  body: string;
  /** 并进已有通知时不再次响铃。 */
  silent: boolean;
  /** 点开要去的地方。 */
  path: string;
  /** 这条通知一共代表了几件事。 */
  count: number;
  /** 私密或合并提醒在登录后重新读取首条记录。 */
  hint?: QueueHint;
}

/** 同类横幅只在同一来源内合并。私密提醒使用浏览器本地分组号，不传主机或设备标识。 */
export function routeNotice(notice: LocalNotice, environmentId?: string, noticeKey?: string): LocalNotice {
  let path = notice.path;
  if (path === '/notifications') {
    const parts: string[] = [];
    const hint = notice.hint;
    if (hint) {
      parts.push('after=' + hint.after, 'kind=' + hint.kind, 'count=' + hint.count);
      if (hint.offsets) parts.push('offsets=' + hint.offsets.join('.'));
    }
    if (noticeKey) parts.push('source=' + noticeKey);
    if (parts.length) path += '?' + parts.join('&');
  } else path = noticePath(path, environmentId);
  return { ...notice, path, tag: noticeKey ? notice.tag + ':' + noticeKey : notice.tag };
}

export interface NotifierTexts {
  /** 隐私模式：只说有哪一类事，不带线程标题。 */
  generic(kind: NotificationKind): string;
  titled(kind: NotificationKind, title: string): string;
  merged(count: number): string;
  body(): string;
}

export interface NotifierSources {
  /** 有持久队列时按游标获取增量，旧版主机仍读取整份收件箱。 */
  items(after?: number): Promise<InboxEntry[] | { records: Notice[]; revision: number }>;
  /** 通知的开关、隐私模式与免打扰时段（环境级设置里的那一组）。 */
  policy(): Promise<NotifyPolicy>;
  /** 这一刻能不能发：页面在后台，并且浏览器允许。 */
  canShow(): boolean;
  show(notice: LocalNotice): void;
  /** 读取失败时保留原游标，交由页面安排重试，即使后续没有新事件也能恢复。 */
  onReadError?(): void;
  texts: NotifierTexts;
  now?(): number;
}

export interface LocalNotifier {
  /** 第一次：把现有的待办都当作已经知道，不为它们发通知。 */
  start(): Promise<void>;
  /** 重新读收件箱，为新出现的待办发通知。 */
  sync(): Promise<void>;
}

export function createLocalNotifier(sources: NotifierSources): LocalNotifier {
  const known = new Set<string>();
  const merged: Partial<Record<NotificationKind, KindWindow>> = {};
  const windows = new Map<NotificationKind, QueueHint>();
  let started = false;
  let cursor: number | undefined;
  let dirty = false;
  let running: Promise<void> | null = null;

  async function run(): Promise<void> {
    let snapshot: Awaited<ReturnType<NotifierSources['items']>>;
    try {
      snapshot = await sources.items(cursor);
    } catch {
      // 收件箱没读出来：什么都先不当成“已经知道”，等下一次再说。
      sources.onReadError?.();
      return;
    }
    const items = Array.isArray(snapshot) ? snapshot : snapshot.records;
    if (!started || !items.length) {
      started = true;
      if (Array.isArray(snapshot)) for (const item of items) known.add(item.id);
      else cursor = snapshot.revision;
      return;
    }
    if (!items.some(item => !known.has(item.id))) return;
    // 新提醒要遵循最新隐私选项。取不到设置时不沿用之前的标题权限。
    let current: NotifyPolicy;
    try { current = await sources.policy(); }
    catch {
      sources.onReadError?.();
      return;
    }
    const now = sources.now?.() ?? Date.now();
    const canShow = sources.canShow();
    const batch = new Map<NotificationKind, LocalNotice>();
    for (const item of items) {
      // 见过的不再打扰（FR-NTF-06：同一事件不重复）；处理掉之后又回来的（稍后处理到点了）也算见过。
      if (known.has(item.id)) continue;
      if (!('revision' in item)) known.add(item.id);
      if (!canShow) continue;
      const kind = 'revision' in item ? item.kind : notificationKindOf(item.kind);
      if (!shouldNotify(current, kind, new Date(now))) continue;
      const decision = mergeNotice(merged, kind, now);
      merged[kind] = decision.state[kind];
      let hint: QueueHint | undefined;
      if ('revision' in item) {
        const prior = windows.get(kind);
        if (decision.fresh) hint = { after: item.revision - 1, kind, count: 1 };
        else if (prior) {
          const offset = item.revision - prior.after;
          if (!prior.offsets && offset === decision.count) hint = { ...prior, count: decision.count };
          else if (decision.count <= 512) {
            const offsets = [...(prior.offsets ?? Array.from({ length: prior.count }, (_, i) => i + 1)), offset];
            if (offsets.join('.').length <= 1024) hint = { ...prior, count: decision.count, offsets };
          }
        }
        // 极大且不连续的批次回到来源的完整历史，不能猜测对应记录。
        if (hint) windows.set(kind, hint);
        else windows.delete(kind);
      }
      batch.set(kind, {
        tag: `marina:${kind}`,
        title: !decision.fresh
          ? sources.texts.merged(decision.count)
          : current.privacyMode
            ? sources.texts.generic(kind)
            : sources.texts.titled(kind, item.threadTitle || 'Ruddan'),
        body: sources.texts.body(),
        // 并进已有通知的那一条不再响铃；合并了就不只代表一个线程，点开进收件箱。
        silent: batch.get(kind)?.silent ?? !decision.fresh,
        path: current.privacyMode || (!decision.fresh && 'revision' in item) ? '/notifications' : !decision.fresh ? '/inbox'
          : 'revision' in item ? noticeTarget(item) : targetOf(item),
        count: decision.count,
        ...(hint && (current.privacyMode || !decision.fresh) ? { hint } : {}),
      });
    }
    if (!Array.isArray(snapshot)) cursor = snapshot.revision;
    for (const notice of batch.values()) sources.show(notice);
  }

  // 读快照期间又有变化时串行补读一次，不能丢掉等待期间的最后一次事件。
  const once = (): Promise<void> => {
    dirty = true;
    return running ??= (async () => {
      try {
        while (dirty) {
          dirty = false;
          await run();
        }
      } finally { running = null; }
    })();
  };
  return { start: once, sync: once };
}
