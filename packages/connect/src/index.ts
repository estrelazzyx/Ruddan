/**
 * @marina/connect 的公开入口。
 * 远程连接（WP-17）：一个客户端连到一个或多个环境，可以走局域网、组网、公网或 SSH。
 * 只在 Node 里用（要开 UDP 套接字、起子进程）；浏览器里的那一半只有 @marina/client-runtime。
 *
 * 最常用的三样：
 * - createEnvironmentBook：环境与路由，会落盘，不含秘密。
 * - pairDevice：用配对码建立设备会话，拿到凭据。
 * - createConnector：把路由、凭据接到一条长连接上，之后从 connector.connection 调方法。
 */
export {
  ConnectError,
  type ConnectErrorCode,
  type ConnectorInfo,
  type ConnectorState,
  type CredentialStore,
  type EnvironmentEntry,
  type PendingPairing,
  type RemoteCredential,
  type Route,
  type RouteAttempt,
  type RouteCheck,
  type RouteInput,
  type RouteKind,
  type RouteProblem,
  type RouteSecurity,
  type SshTarget,
} from './types.ts';
export {
  BOOK_FORMAT,
  BOOK_VERSION,
  createEnvironmentBook,
  parseBook,
  type AddRouteResult,
  type EnvironmentBook,
  type EnvironmentBookOptions,
  type StoredRoute,
} from './environments.ts';
export {
  DEFAULT_PRIORITY,
  DEFAULT_REMOTE_PORT,
  RPC_PATH,
  buildRoute,
  checkRoute,
  classifyHost,
  defaultPriority,
  describeRoute,
  describeSshTarget,
  isPlaintextOnNetwork,
  newRouteId,
  normalizeSshTarget,
  parseRouteInput,
  parseSshTarget,
  routeWarnings,
  securityOf,
  wouldDowngrade,
  type ParsedRoute,
} from './route.ts';
export { createRoutePlanner, type PlannedRoute, type RouteHealth, type RoutePlan, type RoutePlanner, type RoutePlannerOptions, type SkippedRoute, type SkipReason } from './planner.ts';
export { DEFAULT_MAX_SKEW_MS, asDescriptor, codeOfProblem, verifyDescriptor, type Verification, type VerifyOptions, type VerifyProblem } from './verify.ts';
export { messageOf, toConnectError } from './errors.ts';
export {
  DEFAULT_OPEN_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  DESCRIBE_METHOD,
  hostOf,
  openHint,
  openPreAuth,
  probeEnvironment,
  type PreAuthOptions,
  type PreAuthSession,
  type TransportFactory,
} from './preauth.ts';
export { asCredential, asPending, createFileCredentialStore, createMemoryCredentialStore, type FileCredentialStoreOptions } from './credential.ts';
export {
  CLAIM_METHOD,
  PRE_AUTH_METHODS,
  REDEEM_METHOD,
  TICKET_METHOD,
  claimDevice,
  pairingCodeOf,
  pairDevice,
  requestTicket,
  type ClaimOutcome,
  type PairOptions,
  type PairOutcome,
} from './pairing.ts';
export { createConnector, type Connector, type ConnectorOptions } from './connector.ts';
export {
  BEACON_MAGIC,
  DEFAULT_BEACON_INTERVAL_MS,
  DEFAULT_BEACON_TTL_MS,
  DISCOVERY_PORT,
  MAX_BEACON_BYTES,
  MAX_DISCOVERED_ENTRIES,
  MIN_EMIT_INTERVAL_MS,
  broadcastAddresses,
  createBeaconBroadcaster,
  createBeaconListener,
  decodeBeacon,
  encodeBeacon,
  routeForDiscovered,
  type Beacon,
  type BeaconBroadcaster,
  type BeaconContent,
  type BeaconListener,
  type BroadcasterOptions,
  type DiscoveredEnvironment,
  type ListenerOptions,
} from './discovery.ts';
export {
  addressOfNode,
  parseTailscaleStatus,
  readTailscaleStatus,
  routesForTailnet,
  type TailnetNode,
  type TailnetStatus,
} from './tailscale.ts';
export {
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_TUNNEL_WAIT_MS,
  buildSshCommand,
  createSshTunnel,
  createTunnelManager,
  type SshTunnel,
  type SshTunnelOptions,
  type TunnelEvent,
  type TunnelManager,
  type TunnelManagerOptions,
  type TunnelState,
} from './tunnel.ts';
export {
  canConnect,
  findFreePort,
  nodeCreateDgramSocket,
  nodeExecFile,
  nodeSpawn,
  type ChildLike,
  type CreateDgramSocket,
  type DgramLike,
  type ExecFile,
  type ExecResult,
  type SpawnLike,
  type SpawnOptions,
} from './system-adapters.ts';
