/**
 * @marina/client-runtime 的公开入口。
 * 连接运行时（WP-10）：不依赖任何界面框架，Node 与浏览器都能用。
 * 线上形状与方法名以 @marina/contracts（v1）为准；方法名可以由调用方覆盖。
 */
export {
  DEFAULT_NAMES,
  PortError,
  type CallKind,
  type EventPage,
  type FreshnessSnapshot,
  type InboxItemLike,
  type PortErrorCode,
  type PortNotification,
  type PortStatus,
  type RpcPort,
  type RuntimeNames,
  type ThreadEventLike,
  type ThreadSummaryLike,
  type TimerClearer,
  type TimerSetter,
  type TransportHealth,
} from './types.ts';
export { defaultClearTimer, defaultSetTimer } from './timers.ts';
export type { CloseReason, WireTransport } from './transport.ts';
export { createMemoryLink, createMemoryRpcServer, type MemoryLink, type MemoryLinkOptions, type MemoryRpcServer, type RpcRequestRecord } from './memory-transport.ts';
export { createRpcClient, type RpcClient, type RpcClientOptions } from './rpc.ts';
export { createBackoff, type Backoff, type BackoffOptions } from './backoff.ts';
export { createConnection, type ConnectionOptions, type HandshakeContext, type RpcConnection } from './connection.ts';
export { createWebSocketTransport, type WebSocketTransportOptions } from './ws-transport.ts';
export {
  asHello,
  HelloError,
  openSession,
  remoteHandshake,
  SESSION_OPEN_METHOD,
  waitForHello,
  type HelloContext,
  type HelloErrorReason,
  type HelloOptions,
  type RemoteHandshakeOptions,
  type RemoteHandshakeResult,
  type TicketSource,
} from './hello.ts';
export { notificationType, type EventNotificationType } from './wire.ts';
export {
  asTransport,
  mapPortStatus,
  type LinkState,
  type MethodTable,
  type TransportLike,
} from './adapter.ts';
export { createMemoryCursorStore, type CursorStore } from './cursor.ts';
export {
  asThreadEvent,
  createSubscriptionEngine,
  payloadType,
  type SubscriptionEngine,
  type SubscriptionOptions,
} from './subscription.ts';
export { createSnapshotCache, type SnapshotCache, type SnapshotCacheOptions } from './cache.ts';
export {
  DEFAULT_CHANGE_PAYLOAD_TYPES,
  createDomainState,
  type DomainOptions,
  type DomainState,
} from './domain.ts';
export { createFreshness, type FreshnessOptions, type FreshnessTracker } from './freshness.ts';
export {
  OFTEN_OFFLINE_THRESHOLD_SECONDS,
  createRuntime,
  mapHealthState,
  type Environment,
  type EnvironmentOptions,
  type EnvironmentState,
  type Runtime,
} from './runtime.ts';
// 测试与打桩工具：假时钟、可脚本化的假端口、带历史的假服务端。
export { createFakeClock, type FakeClock } from './fake-clock.ts';
export {
  asConnection,
  createHistoryServer,
  createScriptedPort,
  range,
  settle,
  threadEvent,
  type ScriptedPort,
} from './testing.ts';
