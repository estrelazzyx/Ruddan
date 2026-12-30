/**
 * 远程：配对、会话、访客链接与远程网关（FR-RMT-03 到 07、09、10；FR-ENV-05）。
 *
 * - 鉴权逻辑在 @marina/remote-auth；这里给它一个 SQLite 存储（store.ts）和票据密钥（ticket-key.ts）。
 * - methods.ts 是契约里配对、会话、访客各方法的实现，由 rpc.ts 的方法表接进去。
 * - gateway.ts 是给别的设备用的监听：默认不监听， handshake 通过之前什么都做不了。
 * - policy.ts 是几条硬规矩，方法层与网关共用。
 */
export { RemoteGateway, type GatewayOptions } from './gateway.ts';
export { SqliteAuthStore, pruneAuth } from './store.ts';
export { loadTicketKey } from './ticket-key.ts';
export { authHandlers, type AuthMethod, issuerOf, factsOf } from './methods.ts';
export { BOOTSTRAP_METHODS, HANDSHAKE_TIMEOUT_MS, MAX_PENDING_HANDSHAKES, PRE_AUTH_FRAME_LIMIT, rpcCodeOfAuthError } from './policy.ts';
