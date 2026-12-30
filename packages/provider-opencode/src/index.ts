/**
 * OpenCode 驱动（原生协议层）。接线方式、哪些照官方接口描述核实过、哪些是推断，见 README 与协同板。
 */

export { OPENCODE_CAPABILITIES, createOpenCodeAdapter, opencodeAdapter, startOpenCodeSession } from './driver.ts';
export type { OpenCodeAdapterOptions } from './driver.ts';
export { OpenCodeApiError, OpenCodeClient, StreamRejected, fetchTransport } from './client.ts';
export type { CreateSessionInput, HttpMethod, OpenCodeClientOptions, SessionInfo, Transport } from './client.ts';
export { OpenCodeSession } from './session.ts';
export type { OpenCodeSessionOptions, SessionApi } from './session.ts';
export {
  LOOPBACK,
  OPENCODE_USERNAME,
  OPTION_OUTCOMES,
  SseParser,
  basicAuthorization,
  buildServeCommand,
  clip,
  decodeEvent,
  declinedMessage,
  describePermission,
  describeProviderError,
  describeReply,
  errorMessage,
  errorTag,
  generationFromProbes,
  isNotListeningYet,
  parseServeCommand,
  parseServerInfo,
  permissionKind,
  permissionOptions,
  permissionPaths,
  permissionRulesFor,
  serverUrl,
  serveCommand,
  textOfContent,
  toolSummary,
  usageOf,
} from './protocol.ts';
export type {
  DecodedEvent,
  Generation,
  HttpReply,
  PermissionAsk,
  PermissionDecision,
  PermissionRule,
  ServeCommand,
  ServerEvent,
  ServerInfo,
  SseFrame,
} from './protocol.ts';
