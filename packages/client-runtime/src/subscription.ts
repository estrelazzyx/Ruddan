import {
  DEFAULT_NAMES,
  PortError,
  type EventPage,
  type PortNotification,
  type RpcPort,
  type RuntimeNames,
  type ThreadEventLike,
} from './types.ts';
import { createMemoryCursorStore, type CursorStore } from './cursor.ts';
import { notificationType } from './wire.ts';

export interface SubscriptionOptions {
  port: RpcPort;
  names?: Partial<RuntimeNames>;
  cursors?: CursorStore;
  /** 每次向服务端要多少条历史。默认 500。 */
  pageSize?: number;
  /** 订阅处理器抛错时报告，不能中断其他订阅者或游标续传。 */
  onError?: (error: unknown) => void;
  onSync?: (threadId: string, state: 'offline' | 'syncing' | 'live' | 'failed') => void;
}

export interface SubscriptionEngine {
  /**
   * 订阅一个线程的事件流：先从游标之后补齐，再持续推送。事件按序号递增、每条只交付一次。
   * 返回取消函数。
   */
  subscribe(threadId: string, handler: (event: ThreadEventLike) => void): () => void;
  /** 立刻按游标重新补齐。上次因为超时之类的原因没补完时用它。 */
  resync(threadId: string): void;
  /** 本地已经应用到的序号；没订阅过为 0。 */
  cursor(threadId: string): number;
  /** 是否已经追上并在实时推送。 */
  isLive(threadId: string): boolean;
  /** 这个线程上一次补齐失败的原因；没有失败为 null。 */
  failure(threadId: string): string | null;
  counts(): { subscribed: number; live: number };
  /** 有订阅的线程里只要有一个还没追上就是 true。 */
  isBehind(): boolean;
  /** 每交付一条事件就调用一次，用来记「最后一次拿到数据的时间」。 */
  onDelivered(handler: (event: ThreadEventLike) => void): () => void;
  dispose(): void;
}

interface ThreadRecord {
  handlers: Set<(event: ThreadEventLike) => void>;
  cursor: number;
  live: boolean;
  syncing: boolean;
  resyncAgain: boolean;
  failure: string | null;
  /** 收到了但前面还有缺口的事件，按序号攒着。 */
  pending: Map<number, ThreadEventLike>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 把一条通知里的事件取出来；形状不对就返回 null。只认 threadId 与 seq。 */
export function asThreadEvent(value: unknown): ThreadEventLike | null {
  if (!isRecord(value)) return null;
  const threadId = value['threadId'];
  const seq = value['seq'];
  if (typeof threadId !== 'string' || typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return null;
  const at = value['at'];
  return { threadId, seq, at: typeof at === 'number' ? at : undefined, payload: value['payload'] };
}

export function payloadType(event: ThreadEventLike): string | null {
  return isRecord(event.payload) && typeof event.payload['type'] === 'string' ? event.payload['type'] : null;
}

function asPage(value: unknown): EventPage | null {
  if (!isRecord(value) || !Array.isArray(value['events']) || typeof value['hasMore'] !== 'boolean') return null;
  return { events: value['events'] as ThreadEventLike[], hasMore: value['hasMore'] };
}

function isConnectionLoss(error: unknown): boolean {
  return error instanceof PortError && (error.code === 'offline' || error.code === 'disconnected');
}

/**
 * 断线续传（FR-RMT-20）。每个线程记住已应用到的序号；重连后从游标之后补齐，缺的事件按序补上，不丢不重。
 * 「追上」的标志是一次 hasMore 为 false 的订阅响应，不是历史读到了末尾。
 */
export function createSubscriptionEngine(options: SubscriptionOptions): SubscriptionEngine {
  const names: RuntimeNames = { ...DEFAULT_NAMES, ...options.names };
  const cursors = options.cursors ?? createMemoryCursorStore();
  const pageSize = options.pageSize ?? 500;
  const records = new Map<string, ThreadRecord>();
  const deliveredHandlers = new Set<(event: ThreadEventLike) => void>();
  let disposed = false;
  let generation = 0;

  function drain(threadId: string, record: ThreadRecord): void {
    for (;;) {
      const event = record.pending.get(record.cursor + 1);
      if (event === undefined) return;
      record.pending.delete(record.cursor + 1);
      record.cursor += 1;
      cursors.set(threadId, record.cursor);
      for (const handler of record.handlers) {
        try {
          handler(event);
        } catch (error) {
          // 一个订阅者出错不影响别人，也不打断续传。没人接住时至少打印出来，不悄悄吞掉。
          if (options.onError !== undefined) options.onError(error);
          else console.error('[marina/client-runtime] 订阅处理器出错：', error);
        }
      }
      for (const handler of deliveredHandlers) handler(event);
    }
  }

  /** 事件入口：序号不大于游标的直接丢弃；有缺口就先攒着，等缺口补上再按序交付。 */
  function offer(threadId: string, event: ThreadEventLike): void {
    const record = records.get(threadId);
    if (record === undefined) return;
    if (!Number.isInteger(event.seq) || event.seq <= record.cursor) return;
    if (!record.pending.has(event.seq)) record.pending.set(event.seq, event);
    // 序号跳号了：中间缺的事件立刻去补。正在补的时候不用再触发，那一轮会把缺口带上。
    if (event.seq > record.cursor + 1 && !record.syncing) void sync(record, threadId);
    drain(threadId, record);
  }

  async function sync(record: ThreadRecord, threadId: string): Promise<void> {
    // 已经在补了：记下来，补完这一轮再来一次，避免同一个线程并发补齐。
    if (record.syncing) {
      record.resyncAgain = true;
      return;
    }
    const epoch = generation;
    record.syncing = true;
    record.live = false;
    options.onSync?.(threadId, 'syncing');
    record.failure = null;
    try {
      let fromSeq = record.cursor + 1;
      for (;;) {
        // 等待期间被取消订阅了。
        if (records.get(threadId) !== record) return;
        const page = asPage(await options.port.call(names.subscribe, { threadId, fromSeq, limit: pageSize }, 'read'));
        if (generation !== epoch || records.get(threadId) !== record) return;
        if (page === null) throw new PortError('protocol', '订阅返回的数据不合法');
        let highest = record.cursor;
        for (const event of page.events) {
          if (asThreadEvent(event) === null) continue;
          offer(threadId, event);
          if (event.seq > highest) highest = event.seq;
        }
        if (!page.hasMore) break;
        // hasMore 为真却没有新事件，说明服务端的分页出了问题；继续翻只会死循环。
        if (highest < fromSeq) throw new PortError('protocol', '订阅的分页没有前进');
        fromSeq = highest + 1;
      }
      if (records.get(threadId) !== record) return;
      if (record.pending.size > 0) {
        // 翻到最后仍然缺序号：停在缺口处，不跳过。等重新连上或显式 resync 再试。
        record.live = false;
        record.failure = '有事件的序号补不齐';
        return;
      }
      record.live = true;
    } catch (error) {
      record.live = false;
      // 连接断了：等重新连上会再补。其他错误（例如线程不存在）不自动重试，免得无限循环。
      if (generation === epoch && !isConnectionLoss(error)) record.failure = error instanceof Error ? error.message : String(error);
    } finally {
      record.syncing = false;
      if (record.resyncAgain && records.get(threadId) === record) {
        record.resyncAgain = false;
        void sync(record, threadId);
      } else if (generation === epoch && records.get(threadId) === record) {
        options.onSync?.(threadId, record.live ? 'live' : record.failure !== null ? 'failed' : 'offline');
      }
    }
  }

  const stopEvents = options.port.onEvent((notification: PortNotification) => {
    if (disposed || notificationType(notification, names) !== 'thread.event') return;
    const event = asThreadEvent(notification.params);
    if (event !== null) offer(event.threadId, event);
  });

  const stopStatus = options.port.onStatus((status) => {
    if (disposed) return;
    if (status === 'connected') {
      // 新连接上服务端不保留订阅，全部按游标重新补齐。
      for (const [threadId, record] of records) void sync(record, threadId);
      return;
    }
    generation += 1;
    for (const [threadId, record] of records) {
      record.live = false;
      record.resyncAgain = false;
      options.onSync?.(threadId, 'offline');
    }
  });

  return {
    subscribe(threadId, handler) {
      let record = records.get(threadId);
      if (record === undefined) {
        record = {
          handlers: new Set(),
          cursor: cursors.get(threadId),
          live: false,
          syncing: false,
          resyncAgain: false,
          failure: null,
          pending: new Map(),
        };
        records.set(threadId, record);
        void sync(record, threadId);
      }
      record.handlers.add(handler);
      const current = record;
      return () => {
        current.handlers.delete(handler);
        if (current.handlers.size > 0) return;
        if (records.get(threadId) === current) records.delete(threadId);
        // 服务端那边的订阅也撤掉；撤不掉也无妨，下次订阅会覆盖。
        void options.port.call(names.unsubscribe, { threadId }, 'read').catch(() => {});
      };
    },

    resync(threadId) {
      const record = records.get(threadId);
      if (record !== undefined) void sync(record, threadId);
    },

    cursor: (threadId) => records.get(threadId)?.cursor ?? cursors.get(threadId),
    isLive: (threadId) => records.get(threadId)?.live === true,
    failure: (threadId) => records.get(threadId)?.failure ?? null,

    counts() {
      let live = 0;
      for (const record of records.values()) {
        if (record.live) live += 1;
      }
      return { subscribed: records.size, live };
    },

    isBehind: () => {
      for (const record of records.values()) {
        if (!record.live) return true;
      }
      return false;
    },

    onDelivered(handler) {
      deliveredHandlers.add(handler);
      return () => {
        deliveredHandlers.delete(handler);
      };
    },

    dispose() {
      disposed = true;
      stopEvents();
      stopStatus();
      records.clear();
    },
  };
}
