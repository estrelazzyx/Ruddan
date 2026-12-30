/**
 * @marina/remote-auth 的公开入口。
 * 鉴权与配对（WP-3）。存储与密码学都通过接口注入；default.ts 给出用 Node 内置实现组装好的版本。
 */
export {
  AuthError,
  DEVICE_ROLES,
  type AuthErrorCode,
  type AuthScope,
  type Device,
  type DeviceInfo,
  type DeviceRole,
  type DeviceState,
  type GuestGrant,
  type Issuer,
  type MinTransport,
  type PairingGrant,
  type ProofInput,
  type ProofVerifier,
  type RedeemResult,
  type RevocationEvent,
  type SecretHasher,
  type Session,
  type SessionInfo,
  type TicketCodec,
  type TicketGrant,
  type TransportFacts,
  type TransportGuard,
} from './types.ts';
export {
  LOCAL_AUTH_SCOPES,
  MANAGEMENT_SCOPES,
  ROLE_PRESETS,
  dedupeScopes,
  isSubset,
  missingScopes,
  requireScopes,
  roleScopes,
} from './scopes.ts';
export { createMemoryStore, type AuthStore } from './store.ts';
/** 存储记录到契约线上视图的转换。服务端的 RPC 结果直接用它们的返回值。 */
export { deviceView, sessionView } from './views.ts';
export {
  PAIRING_CODE_TTL_MS,
  PROOF_TTL_MS,
  SESSION_IDLE_TTL_MS,
  TICKET_TTL_MS,
  ATTEMPT_LIMIT,
  ATTEMPT_WINDOW_MS,
  createAuthService,
  formatPairingCode,
  normalizePairingCode,
  type AuthService,
  type AuthServiceOptions,
} from './service.ts';
export { constantTimeEqualString, fromBase64url, secretHasher, sha256, toBase64url } from './secrets.ts';
export {
  DEFAULT_PROOF_TTL_MS,
  createProof,
  generateDeviceKeyPair,
  proofVerifier,
  type DeviceKeyPair,
  type ProofClaims,
} from './proof.ts';
export { createTicketCodec, type TicketCodecOptions } from './ticket-codec.ts';
export {
  buildPairingLink,
  isLoopbackHostname,
  isLoopbackUrl,
  pairingCodeFromLink,
  transportFactsFor,
  transportGuard,
} from './transport.ts';
export { createNodeAuthService, generateTicketKey } from './default.ts';
