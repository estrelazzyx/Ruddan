/**
 * 鉴权与配对（WP-3）的类型。
 * 本包不依赖具体的存储与密码学实现：这两样都通过接口注入，见文末的四个边界接口。
 *
 * 作用域、设备角色与线上形状都来自 @marina/contracts（v1）。
 * 带 Device、Session、PairingCode 的是**存储里的记录**，含哈希与公钥，不直接上网；
 * 对外交付的一律是 views.ts 转出来的契约视图（DeviceInfo、SessionInfo 等），从构造上不含哈希。
 */
import type {
  DeviceInfo,
  DeviceRole,
  DeviceState,
  GuestGrantView,
  MinTransport,
  PairingGrantView,
  RedeemResultView,
  Scope,
  SessionInfo,
  TicketGrantView,
} from '@marina/contracts';

/** 作用域。就是契约的 Scope；保留这个别名只是为了不改已有的引用。 */
export type AuthScope = Scope;

export { DEVICE_ROLES, type DeviceRole, type DeviceState, type MinTransport } from '@marina/contracts';

/** 存储里的设备记录。公钥用来验设备证明；认领凭据只存哈希。对外用 deviceView()。 */
export interface Device {
  id: string;
  /** 客户端自报的展示名，不可信，只用于给人看。 */
  name: string;
  /** 设备证明公钥（base64url）。算法由注入的 ProofVerifier 决定。 */
  publicKey: string;
  role: DeviceRole;
  /** 配对时授予的作用域上限。之后只能在这个范围内调整（FR-RMT-05）。 */
  grantedScopes: readonly Scope[];
  /** 当前生效的作用域，是 grantedScopes 的子集。 */
  scopes: readonly Scope[];
  state: DeviceState;
  /** 配对时所经通道的最低要求，之后这个设备的会话都继承它。 */
  minTransport: MinTransport;
  /** 待审批设备的认领凭据的哈希。批准之后作废。 */
  pendingTokenHash: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

/** 存储里的会话记录。令牌只存哈希。对外用 sessionView()。 */
export interface Session {
  id: string;
  kind: 'device' | 'guest';
  /** 访客会话没有设备。 */
  deviceId: string | null;
  scopes: readonly Scope[];
  minTransport: MinTransport;
  /** 长效令牌的哈希。明文只在兑换响应里出现一次，之后只存哈希（FR-SEC-03）。 */
  tokenHash: string;
  /** 访客会话只能看到这一个线程（FR-RMT-10）。 */
  guestThreadId: string | null;
  createdAt: number;
  lastActiveAt: number;
  /** 闲置到期时间。过了它必须重新配对（FR-RMT-04）。 */
  idleExpiresAt: number;
  revokedAt: number | null;
}

/** 一次性配对码。存储里只有哈希。会话与配对码都不绑定任何网络地址（FR-RMT-18）。 */
export interface PairingCode {
  id: string;
  codeHash: string;
  scopes: readonly Scope[];
  role: DeviceRole;
  /** 兑换之后还要等已有设备上的用户批准（FR-RMT-12）。 */
  requireApproval: boolean;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
}

/** 本服务签发的每一张短时票据都留一条记录，用来保证一次性使用。 */
export interface TicketRecord {
  jti: string;
  sessionId: string;
  expiresAt: number;
  redeemedAt: number | null;
}

/** 设备证明里用过的随机数，在有效期内不得重复（防重放）。 */
export interface ProofNonce {
  sessionId: string;
  hash: string;
  expiresAt: number;
}

export type AuthErrorCode =
  | 'invalid_params'
  | 'invalid_code'
  | 'code_expired'
  | 'code_used'
  | 'invalid_token'
  | 'session_revoked'
  | 'session_expired'
  | 'device_pending'
  | 'not_pending'
  | 'invalid_proof'
  | 'proof_expired'
  | 'proof_replayed'
  | 'invalid_ticket'
  | 'ticket_expired'
  | 'ticket_replayed'
  | 'transport_downgrade'
  | 'scope_escalation'
  | 'not_found'
  | 'forbidden'
  | 'guest_restricted'
  | 'too_many_attempts';

/** 鉴权失败。message 里永远不含配对码、令牌、密钥这类秘密。 */
export class AuthError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

/** 操作的发起者。local 是本机回环连接，持有全部作用域；否则必须是一个仍然有效的会话。 */
export type Issuer = { kind: 'local' } | { kind: 'session'; sessionId: string };

/** 连接所经通道的事实，由服务端从套接字得到。 */
export interface TransportFacts {
  loopback: boolean;
  tls: boolean;
}

/** 设备证明：设备私钥对 sessionId、nonce、issuedAt 组成的规范化串的签名。 */
export interface ProofInput {
  nonce: string;
  issuedAt: number;
  signature: string;
}

/** 吊销或作用域变更的通知。服务端据此立刻断开对应的长连接，验收是 5 秒内（FR-RMT-09）。 */
export type RevocationEvent =
  | { type: 'session'; sessionId: string; deviceId: string | null; reason: 'revoked' | 'scopes_changed' }
  | { type: 'all'; reason: 'revoked' };

// ---------- 对外交付的结果：就是契约的线上视图 ----------
// 旧名保留为别名。它们不含任何哈希，服务端拿到可以直接作为 RPC 结果发出去。

export type PairingGrant = PairingGrantView;
export type RedeemResult = RedeemResultView;
export type TicketGrant = TicketGrantView;
export type GuestGrant = GuestGrantView;
export type { DeviceInfo, SessionInfo };

// ---------- 内部边界接口 ----------
// 密码学与编解码由 proof.ts、ticket-codec.ts、secrets.ts、transport.ts 实现，由调用方注入。
// 这四个结构与那四个模块的导出一一对应，TS 按结构兼容。

export interface SecretHasher {
  /** 供存储用的单向哈希。码与令牌都是高熵随机值。 */
  hashSecret(secret: string): string;
  constantTimeEqual(a: string, b: string): boolean;
}

export interface ProofVerifier {
  /** 返回 null 表示证明有效，否则返回错误码。issuedAt 与 now 之差超过有效期即无效。 */
  verifyProof(input: {
    publicKey: string;
    sessionId: string;
    nonce: string;
    issuedAt: number;
    signature: string;
    now: number;
  }): string | null;
}

export interface TicketCodec {
  /** 把一段声明编码成不透明的短时票据，自带签发与过期时间。密钥与「现在」由实现方注入。 */
  issue(claims: Record<string, unknown>, ttlMs: number): string;
  /** 被篡改、已过期、密钥不符都返回 null。 */
  redeem(token: string): Record<string, unknown> | null;
}

export interface TransportGuard {
  /** 经 TLS 配对得到的会话（minTransport 为 'tls'）不得降级到非回环的明文通道。返回 null 表示允许。 */
  check(
    session: { minTransport: MinTransport },
    actual: TransportFacts,
  ): string | null;
}
