/**
 * 连接运行时（WP-10）的类型。
 * 核心文件不 import 任何 node:* 模块，只依赖运行时全局，所以 Node 与浏览器都能用。
 * 线上形状以 @marina/contracts（v1）为准：这里的 Like 类型是它的结构子集，
 * 契约的 ThreadEvent、Page、ThreadSummary 可以直接传进来。
 */

export type PortStatus = 'connecting' | 'connected' | 'reconnecting' | 'closed';

export type CallKind = 'read' | 'write';

export type PortErrorCode =
  /** 没有连接，调用根本没有发出去。 */
  | 'offline'
  /** 读调用：连接在收到结果之前断开。 */
  | 'disconnected'
  /** 写调用：连接在收到结果之前断开，结果未知。不会自动重发。 */
  | 'outcome_unknown'
  | 'timeout'
  /** 服务端返回了错误，remoteCode 是它的错误码。 */
  | 'remote'
  /** 服务端返回的数据不符合约定。 */
  | 'protocol'
  /** 握手失败。 */
  | 'handshake';

export class PortError extends Error {
  readonly code: PortErrorCode;
  /** 服务端返回的错误码；只在 code 为 remote 时有值。 */
  readonly remoteCode: string | null;
  /** 服务端随错误附带的附加信息；只在 code 为 remote 且对方带了时有值。 */
  readonly data: unknown;

  constructor(code: PortErrorCode, message: string, remoteCode: string | null = null, data?: unknown) {
    super(message);
    this.name = 'PortError';
    this.code = code;
    this.remoteCode = remoteCode;
    this.data = data;
  }
}

/** 服务端主动推送的一条通知。 */
export interface PortNotification {
  method: string;
  params: unknown;
}

/**
 * 一个环境的调用入口。连接层（connection.ts）实现它；续传、领域状态只依赖这个接口。
 * 通过连接鉴权不等于什么都能做：作用域由服务端逐方法校验，这里只负责收发。
 */
export interface RpcPort {
  /** 发起一次远程调用。kind 为 write 的调用在断线时不会自动重试。 */
  call(method: string, params?: unknown, kind?: CallKind): Promise<unknown>;
  /** 订阅服务端主动推送的通知，返回取消函数。 */
  onEvent(handler: (notification: PortNotification) => void): () => void;
  /** 连接状态变化。每次进入 connected 都表示一条新连接，调用方需要重新订阅。 */
  onStatus(handler: (status: PortStatus) => void): () => void;
}

/** 线程事件的最小形状：续传只认 threadId 与 seq。 */
export interface ThreadEventLike<P = unknown> {
  threadId: string;
  /** 线程内单调递增，从 1 开始。 */
  seq: number;
  at?: number;
  payload: P;
}

export interface EventPage {
  events: ThreadEventLike[];
  hasMore: boolean;
}

/** 线程摘要的最小形状：缓存只认 id、updatedAt、lastSeq。 */
export interface ThreadSummaryLike {
  id: string;
  updatedAt: number;
  /** 该线程事件流的最后一个序号。 */
  lastSeq: number;
}

/** 待办的最小形状。 */
export interface InboxItemLike {
  id: string;
  updatedAt?: number;
  createdAt?: number;
  resolvedAt?: number | null;
}

/**
 * 运行时自己要用的几个方法与事件的名字。
 * 默认值就是契约 v1：通知统一是 { method: 'event', params: { type, ... } }，
 * 所以 threadEvent 是通知的方法名，threadChanged 与 inboxChanged 是 params 里的类型。
 * names.test.ts 在编译期核对它们都在契约的方法表与通知类型里。
 */
export interface RuntimeNames {
  /** 从游标开始重放并转为实时推送，返回一页事件。 */
  subscribe: string;
  /** 只读历史，不改变订阅。 */
  history: string;
  unsubscribe: string;
  listThreads: string;
  listInbox: string;
  /** 承载线程事件的通知方法名。 */
  threadEvent: string;
  /** 线程摘要有变化的通知方法名。 */
  threadChanged: string;
  /** 待办有变化的通知方法名。 */
  inboxChanged: string;
}

export const DEFAULT_NAMES: Readonly<RuntimeNames> = {
  subscribe: 'thread.subscribe',
  history: 'thread.history',
  unsubscribe: 'thread.unsubscribe',
  listThreads: 'thread.list',
  listInbox: 'inbox.list',
  threadEvent: 'event',
  threadChanged: 'thread.changed',
  inboxChanged: 'inbox.changed',
};

/** 定时器注入：测试里用假时钟，可以精确断言退避。 */
export type TimerSetter = (callback: () => void, ms: number) => unknown;
export type TimerClearer = (handle: unknown) => void;

/** 传输健康：只描述「连得上、有帧来」，与数据是否新鲜无关。两者分开呈现（FR-RMT-16）。 */
export interface TransportHealth {
  /** never：还没连上过；closed：用户主动关闭。 */
  state: 'never' | 'connecting' | 'connected' | 'reconnecting' | 'closed';
  /** 连续失败的次数，连上后归零。 */
  failures: number;
  lastConnectedAt: number | null;
  /** 最近一次收到任何一帧的时间。连着但一直没有帧时，它与「现在」的差在变大。 */
  lastFrameAt: number | null;
  lastError: string | null;
  nextRetryAt: number | null;
}

/** 数据新鲜度：只描述「手上的数据有多旧」，与传输是否健康无关。 */
export interface FreshnessSnapshot {
  /** 最近一次从服务端拿到快照或事件的时间。 */
  lastDataAt: number | null;
  lastEventAt: number | null;
  /** 有订阅的线程还没追上。 */
  behind: boolean;
  subscribed: number;
  live: number;
  connected: boolean;
}
