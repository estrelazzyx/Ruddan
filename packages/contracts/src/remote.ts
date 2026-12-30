/**
 * 配对、设备与会话在线上的形状（FR-RMT-04、05、07、09、10、12、18、19）。
 *
 * 这里只放**可以发给客户端**的字段。令牌哈希、配对码哈希、待审批凭据的哈希一律不出服务端。
 * 长效令牌与配对码的明文只在签发或兑换的响应里出现一次，不得写进日志（FR-SEC-03）。
 */
import type { DeviceRole, Scope } from './scopes.ts';

/** 会话建立时所经通道的最低要求。经 TLS 配对得到的会话不得降级到非回环的明文通道（FR-SEC-07）。 */
export type MinTransport = 'loopback' | 'tls';

/** pending：等已有设备上的用户批准之后才能使用（FR-RMT-12）。 */
export type DeviceState = 'pending' | 'active' | 'revoked';

export interface DeviceInfo {
  id: string;
  /** 客户端自报的展示名，不可信，只用于给人看。 */
  name: string;
  role: DeviceRole;
  /** 配对时授予的作用域上限。之后只能在这个范围内调整（FR-RMT-05）。 */
  grantedScopes: Scope[];
  /** 当前生效的作用域，是 grantedScopes 的子集。 */
  scopes: Scope[];
  state: DeviceState;
  minTransport: MinTransport;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

export interface SessionInfo {
  id: string;
  kind: 'device' | 'guest';
  /** 访客会话没有设备。 */
  deviceId: string | null;
  scopes: Scope[];
  /** 访客会话只能看到这一个线程（FR-RMT-10）。 */
  guestThreadId: string | null;
  createdAt: number;
  lastActiveAt: number;
  /** 闲置到期时间。过了它必须重新配对（FR-RMT-04）。 */
  idleExpiresAt: number;
  revokedAt: number | null;
}

/** 生成一次性配对码的结果。配对码视为密码，不出现在日志与截图中（FR-RMT-04）。 */
export interface PairingGrantView {
  id: string;
  /** 配对码明文，只在这里出现一次。有效期 10 分钟。 */
  code: string;
  /** 给人看的配对链接：配对码只放在片段里，不会随请求发给任何服务器。 */
  url: string | null;
  expiresAt: number;
  scopes: Scope[];
  role: DeviceRole;
  /** 兑换之后还要等已有设备上的用户批准（FR-RMT-12）。 */
  requireApproval: boolean;
}

/** 兑换配对码的结果。token 与 pendingToken 二者只出现其一：待审批时没有会话，只有认领凭据。 */
export interface RedeemResultView {
  device: DeviceInfo;
  session: SessionInfo | null;
  /** 长效令牌的明文，只在这里出现一次。 */
  token: string | null;
  /** 待审批设备的认领凭据：只能用来查询审批结果并换取正式令牌。 */
  pendingToken: string | null;
}

/** 短时票据，用来建立长连接。有效期默认 60 秒，一次性（FR-RMT-07）。 */
export interface TicketGrantView {
  ticket: string;
  expiresAt: number;
}

/** 只读访客链接（FR-RMT-10）。关闭分享即失效。 */
export interface GuestGrantView {
  id: string;
  token: string;
  expiresAt: number;
  threadId: string;
}
