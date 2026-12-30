import { createSnapshotCache } from './cache.ts';
import type { CursorStore } from './cursor.ts';
import { asThreadEvent, createSubscriptionEngine, payloadType, type SubscriptionEngine } from './subscription.ts';
import { defaultClearTimer, defaultSetTimer } from './timers.ts';
import {
  DEFAULT_NAMES,
  PortError,
  type InboxItemLike,
  type RpcPort,
  type RuntimeNames,
  type ThreadEventLike,
  type ThreadSummaryLike,
  type TimerClearer,
  type TimerSetter,
} from './types.ts';
import { notificationType } from './wire.ts';

/**
 * 这些线程事件说明线程摘要有变化，需要重新拉一次列表。
 * 取值是契约 v1 的载荷类型。待办的变化不走线程事件流，由 inbox.changed 通知触发。
 */
export const DEFAULT_CHANGE_PAYLOAD_TYPES: readonly string[] = [
  'thread.created',
  'thread.state',
  'thread.archived',
  'thread.unarchived',
  'thread.pinned',
  'thread.mode',
  'inbox.resolved',
  'turn.end',
  'rate.limited',
];

export interface DomainOptions {
  port: RpcPort;
  names?: Partial<RuntimeNames>;
  cursors?: CursorStore;
  pageSize?: number;
  changePayloadTypes?: readonly string[];
  /** 多长时间内的变化合并成一次重新拉取。默认 50 毫秒。 */
  debounceMs?: number;
  now?: () => number;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
  /** 连上之后自动拉一次快照。默认 true。 */
  autoLoad?: boolean;
}

/**
 * 领域状态：线程列表、待办列表的快照，加上按游标续传的线程事件流。
 * 列表只来自服务端的快照：收到「有变化」的信号就重新拉，不在本地推算线程状态。
 */
export interface DomainState {
  /** 线程列表。离线时也读得到，是最后一次拿到的快照。 */
  threads(): ThreadSummaryLike[];
  /** 待办列表。同上。 */
  inbox(): InboxItemLike[];
  /** 拉一次列表快照并应用。没连接时以 PortError（offline）拒绝。 */
  load(): Promise<void>;
  /** 稍后重新拉一次快照；短时间内的多次调用合并成一次。 */
  refresh(): void;
  /** 订阅一个线程的事件流，按序号续传。 */
  subscribe(threadId: string, handler: (event: ThreadEventLike) => void): () => void;
  /** 列表内容变了（新的快照已经应用）。 */
  onChange(listener: () => void): () => void;
  readonly engine: SubscriptionEngine;
  dispose(): void;
}

function asList(value: unknown, key: string): unknown[] | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const list = (value as Record<string, unknown>)[key];
  return Array.isArray(list) ? list : null;
}

export function createDomainState(options: DomainOptions): DomainState {
  const names: RuntimeNames = { ...DEFAULT_NAMES, ...options.names };
  const changeTypes = new Set(options.changePayloadTypes ?? DEFAULT_CHANGE_PAYLOAD_TYPES);
  const debounceMs = options.debounceMs ?? 50;
  const autoLoad = options.autoLoad ?? true;
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const threadCache = createSnapshotCache<ThreadSummaryLike>({ keyOf: (thread) => thread.id, versionOf: (thread) => thread.updatedAt });
  const inboxCache = createSnapshotCache<InboxItemLike>({
    keyOf: (item) => item.id,
    versionOf: (item) => item.updatedAt ?? item.createdAt ?? 0,
  });
  const engine = createSubscriptionEngine({
    port: options.port,
    names,
    cursors: options.cursors,
    pageSize: options.pageSize,
  });
  const changeListeners = new Set<() => void>();
  // 快照请求的代数：发出去时加一，应用时比较。旧请求的响应不许覆盖已经应用的新快照。
  let requested = 0;
  let applied = 0;
  let refreshTimer: unknown;

  function notifyChange(): void {
    for (const listener of changeListeners) listener();
  }

  async function load(): Promise<void> {
    const generation = ++requested;
    const [threadsRaw, inboxRaw] = await Promise.all([
      options.port.call(names.listThreads, {}, 'read'),
      options.port.call(names.listInbox, {}, 'read'),
    ]);
    // 等待期间已经有更新的快照应用了，这一份是旧的：丢弃（FR-RMT-16）。
    if (generation <= applied) return;
    const threads = asList(threadsRaw, 'threads');
    const inbox = asList(inboxRaw, 'items');
    if (threads === null || inbox === null) throw new PortError('protocol', '列表快照的形状不合法');
    threadCache.putAll(threads as ThreadSummaryLike[], 'replace');
    inboxCache.putAll(inbox as InboxItemLike[], 'replace');
    applied = generation;
    notifyChange();
  }

  function refresh(): void {
    if (refreshTimer !== undefined) return;
    refreshTimer = setTimer(() => {
      refreshTimer = undefined;
      void load().catch(() => {
        // 拉不到就保留手上的缓存；重新连上时会自动再拉。
      });
    }, debounceMs);
  }

  const stopEvents = options.port.onEvent((notification) => {
    const kind = notificationType(notification, names);
    if (kind === null) return;
    // 连接级通知：只说明「有东西变了」，不带内容，所以重新拉一次快照。
    if (kind === 'thread.changed' || kind === 'inbox.changed') {
      refresh();
      return;
    }
    const event = asThreadEvent(notification.params);
    const type = event === null ? null : payloadType(event);
    if (type !== null && changeTypes.has(type)) refresh();
  });

  const stopStatus = options.port.onStatus((status) => {
    if (status === 'connected' && autoLoad) {
      void load().catch(() => {});
    }
  });

  return {
    threads: () => threadCache.all(),
    inbox: () => inboxCache.all(),
    load,
    refresh,
    subscribe: (threadId, handler) => engine.subscribe(threadId, handler),
    onChange(listener) {
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
      };
    },
    engine,
    dispose() {
      stopEvents();
      stopStatus();
      if (refreshTimer !== undefined) clearTimer(refreshTimer);
      engine.dispose();
    },
  };
}
