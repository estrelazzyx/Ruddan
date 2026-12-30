/**
 * 收件箱的打桩：列出、处理、稍后处理、取消稍后、略过。纯逻辑，不依赖 React 与 DOM。
 *
 * 相对路径 import 一律带扩展名。
 */
import {
  TransportError,
  type InboxEntry,
  type InboxListing,
  type StubContext,
  type StubMethods,
  type StubWorld,
} from '../../lib/transport.ts';
import { INBOX_KIND_ORDER, type StubInboxRecord } from '../../lib/stub/world.ts';
import { accepted, dismissInboxItem, inboxChanged, requireInboxRecord, resolveInboxItem } from '../threads/shared/bridge.ts';

export interface InboxStubOptions {
  /** 默认 setTimeout；“稍后处理”到点后用它把待办唤醒。测试里换成不执行。 */
  schedule?: (fn: () => void, delayMs: number) => unknown;
}

/** 与服务端收件箱投影同一个次序：按类型的轻重，同类里等得久的在前（FR-INB-07）。 */
export function sortInbox(items: readonly InboxEntry[]): InboxEntry[] {
  return [...items].sort(
    (a, b) => INBOX_KIND_ORDER.indexOf(a.kind) - INBOX_KIND_ORDER.indexOf(b.kind) || b.waitedMs - a.waitedMs || (a.id < b.id ? -1 : 1),
  );
}

function toEntry(record: StubInboxRecord, now: number): InboxEntry {
  return { ...record.entry, waitedMs: Math.max(0, now - record.entry.createdAt), snoozedUntil: record.snoozedUntil };
}

/** 首屏待办队列。已处理的、被略过的不出现；被稍后处理的在到期之前也不出现，除非明确要看（FR-INB-08）。 */
export function inboxListing(
  world: StubWorld,
  now: number,
  filter: { includeSnoozed?: boolean; kinds?: readonly InboxEntry['kind'][]; projectRoot?: string } = {},
): InboxListing {
  const visible = world.inbox.filter(
    (record) =>
      record.resolvedAt === null &&
      (filter.includeSnoozed === true || (record.snoozedUntil ?? 0) <= now) &&
      (filter.kinds === undefined || filter.kinds.includes(record.entry.kind)) &&
      (filter.projectRoot === undefined || record.entry.projectRoot === filter.projectRoot),
  );
  const items = sortInbox(visible.map((record) => toEntry(record, now)));
  const byKind: InboxListing['summary']['byKind'] = { approval: 0, question: 0, waiting: 0, review: 0, failed: 0 };
  let awake = 0;
  let oldest = 0;
  for (const item of items) {
    if ((item.snoozedUntil ?? 0) > now) continue;
    byKind[item.kind] += 1;
    awake += 1;
    oldest = Math.max(oldest, item.waitedMs);
  }
  return { revision: world.inboxRevision, asOf: now, items, summary: { total: awake, byKind, oldestWaitedMs: oldest } };
}

export function createInboxStub(world: StubWorld, options: InboxStubOptions = {}): Partial<StubMethods> {
  const schedule = options.schedule ?? ((fn: () => void, delayMs: number): unknown => setTimeout(fn, delayMs));

  return {
    'inbox.list': (params, ctx) =>
      inboxListing(world, ctx.now(), {
        includeSnoozed: params.includeSnoozed,
        ...(params.kinds === undefined ? {} : { kinds: params.kinds }),
        ...(params.projectRoot === undefined ? {} : { projectRoot: params.projectRoot }),
      }),

    'inbox.resolve': (params, ctx) => {
      resolveInboxItem(ctx, params.itemId, params.response);
      return accepted();
    },

    'inbox.snooze': (params, ctx) => {
      const record = requireInboxRecord(world, params.itemId);
      if (record.resolvedAt !== null) throw new TransportError('conflict', '这条待办已经处理过了');
      if (!Number.isFinite(params.until) || params.until <= ctx.now()) throw new TransportError('invalid_params', '稍后处理的时间要在现在之后');

      record.snoozedUntil = params.until;
      inboxChanged(ctx, { changed: [record.entry.id] });

      const until = params.until;
      schedule(() => {
        // 到期重新出现。期间又被改过时间或已经处理的不动。
        if (record.resolvedAt !== null || record.snoozedUntil !== until) return;
        record.snoozedUntil = null;
        inboxChanged(ctx, { changed: [record.entry.id] });
        ctx.push({ type: 'thread.changed', threadId: record.entry.threadId });
      }, until - ctx.now());
      return accepted();
    },

    'inbox.unsnooze': (params, ctx) => {
      const record = requireInboxRecord(world, params.itemId);
      if (record.snoozedUntil === null) throw new TransportError('not_found', '这条待办没有被稍后处理');
      record.snoozedUntil = null;
      inboxChanged(ctx, { changed: [record.entry.id] });
      ctx.push({ type: 'thread.changed', threadId: record.entry.threadId });
      return accepted();
    },

    'inbox.dismiss': (params, ctx) => {
      dismissInboxItem(ctx, params.itemId);
      return accepted();
    },
  };
}
