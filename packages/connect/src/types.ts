/**
 * 远程连接（WP-17）的类型：路由、凭据、环境簿、连接器的状态。
 *
 * 三种到达方式（局域网、组网、SSH）只是路由不同，连上之后的执行模型完全一样（FR-RMT-03）：
 * 都是一条 WebSocket 上的 JSON-RPC，握手都是「读环境描述 → 换票据 → 交票据」。
 *
 * 这里分清楚两样东西：
 * - **环境簿**（EnvironmentBook）里放环境、路由、哪个是当前环境。它会整份落盘，所以不含任何秘密。
 * - **凭据**（RemoteCredential）是长效令牌与设备私钥，按环境存，不按路由存（FR-RMT-18：一次配对所有路由有效）。
 */
import type { MinTransport } from '@marina/contracts';

/** 局域网直连、Tailscale 这类组网、公网地址、SSH 隧道。 */
export type RouteKind = 'lan' | 'tailnet' | 'public' | 'ssh';

/** 内容过网络时靠什么保密。none 是明文。 */
export type RouteSecurity = 'tls' | 'ssh' | 'none';

/** SSH 隧道那一头：对方机器上的远程网关。 */
export interface SshTarget {
  host: string;
  user?: string | null;
  port?: number;
  /** 对方机器上 Ruddan 远程网关的端口，默认与服务端一致（47101）。 */
  remotePort?: number;
}

export interface Route {
  id: string;
  environmentId: string;
  kind: RouteKind;
  /** 直连路由的 RPC 地址（ws:// 或 wss://）。SSH 路由留 null：隧道起来之后才知道本机的端口。 */
  url: string | null;
  /** 只有 SSH 路由有。 */
  ssh?: SshTarget;
  /** 数字小的先用。省略时按类型取默认值。 */
  priority?: number;
  /** 给人看的名字，例如「家里的 Mac」。 */
  label?: string | null;
}

/** 路由哪里不对。message 里给人看的话。 */
export type RouteProblem =
  | 'bad_url'
  | 'unsupported_scheme'
  | 'has_userinfo'
  | 'has_query'
  | 'has_fragment'
  | 'has_path_prefix'
  | 'public_plaintext'
  | 'ssh_mismatch';

export type RouteCheck = { ok: true } | { ok: false; problem: RouteProblem; message: string };

/**
 * 一个环境的凭据。长效令牌与设备私钥只存在凭据库里，不进环境簿、不进日志、不进错误信息（FR-SEC-03）。
 */
export interface RemoteCredential {
  environmentId: string;
  /** 长效令牌的明文。配对成功那一次拿到，之后原样保存。 */
  token: string;
  /** 设备证明密钥（Ed25519，base64url 的 32 字节原始密钥）。换票据时要它签名（FR-RMT-07）。 */
  publicKey: string;
  privateKey: string;
  /** 配对时建立的会话。设备证明是对它签名的，所以要和令牌一起保存。 */
  sessionId: string;
  /** 配对时所经通道的最低要求。之后不走比它更弱的通道（FR-SEC-07）。 */
  minTransport: MinTransport;
  deviceId: string;
  deviceName: string;
  createdAt: number;
}

/** 等审批的配对：认领凭据只能用来查询审批结果并换取正式令牌（FR-RMT-12）。同样是秘密。 */
export interface PendingPairing {
  environmentId: string;
  pendingToken: string;
  publicKey: string;
  privateKey: string;
  /** 兑换时自报的设备名。认领成功后写进凭据，省得再问一遍。 */
  deviceName: string;
  createdAt: number;
}

/** 凭据库。生产实现应当是操作系统的凭据库；本包给的文件实现只是退而求其次，见 credential.ts。 */
export interface CredentialStore {
  get(environmentId: string): RemoteCredential | null;
  /** 已有就覆盖：重新配对会换掉旧令牌。 */
  put(credential: RemoteCredential): void;
  delete(environmentId: string): boolean;
  list(): string[];
  savePending(pending: PendingPairing): void;
  loadPending(environmentId: string): PendingPairing | null;
  clearPending(environmentId: string): void;
}

/** 环境簿里的一条：一个环境与它的全部路由。没有秘密。 */
export interface EnvironmentEntry {
  id: string;
  name: string;
  routes: Route[];
  addedAt: number;
}

/** 路由的输入：人给的东西。地址可以写成 ws://…/rpc、https://…、host:port、user@host 这几种。 */
export interface RouteInput {
  /** 直连路由的地址。 */
  address?: string;
  /** SSH 路由的目标。给了它就是 SSH 路由。 */
  target?: SshTarget;
  /** 不给时按地址推断：私网地址算局域网，Tailscale 的地址算组网，带点的主机名与公网地址算公网。 */
  kind?: RouteKind;
  priority?: number;
  label?: string | null;
}

export type ConnectorState =
  | 'never'
  | 'connecting'
  | 'online'
  /** 连不上或断了。不叫「失败」：一个环境离线不该被报成连接失败（FR-ENV-12）。 */
  | 'offline'
  /** 没有凭据，或者凭据被拒：要重新配对。不再自动重试。 */
  | 'needs_pairing'
  /** 地址后面不是预期的那个环境。凭据没有发出去，也不会再发。 */
  | 'wrong_environment'
  /** 两端的线协议版本不一致，重试没有用。 */
  | 'protocol_mismatch'
  /** 这个环境一条能用的路由都没有：还没加，或者都被跳过并写明了原因。 */
  | 'unroutable'
  /** 用户关掉的。 */
  | 'closed';

export type ConnectErrorCode =
  | 'no_credential'
  | 'no_route'
  /** 连不上，或者对方没有按 Ruddan 的约定回应。多半是临时的：对方没开机、在睡觉、端口不通。 */
  | 'unreachable'
  | 'wrong_environment'
  | 'protocol_mismatch'
  | 'clock_skew'
  /** 长效令牌或设备证明被拒：要重新配对。 */
  | 'session_rejected'
  /** 这条路由比配对时所经的通道弱（FR-SEC-07）。 */
  | 'transport_downgrade'
  /** 配对码或认领凭据被拒。 */
  | 'pairing_rejected'
  /** 对方的 env.describe 不符合约定。 */
  | 'bad_descriptor'
  | 'tunnel'
  /** Tailscale 用不了：没装、没登录，或者没连上。 */
  | 'tailscale'
  | 'invalid_route'
  /** 没有这个环境或路由，或者已经有了。 */
  | 'not_found'
  | 'conflict'
  | 'storage';

/** 连接与配对里的错误。message 里永远不含令牌、票据、配对码与私钥。 */
export class ConnectError extends Error {
  readonly code: ConnectErrorCode;
  /** true 表示重试没有用（要重新配对、地址写错了、版本对不上）。 */
  readonly permanent: boolean;

  constructor(code: ConnectErrorCode, message: string, permanent = false) {
    super(message);
    this.name = 'ConnectError';
    this.code = code;
    this.permanent = permanent;
  }
}

/** 一轮尝试里，某条路由试到哪一步不行的。给诊断用（FR-OPS-09）。 */
export interface RouteAttempt {
  routeId: string;
  /** 写给人看的一行：类型与地址。 */
  route: string;
  at: number;
  code: ConnectErrorCode;
  message: string;
}

/** 连接器额外拿到的几样东西，重连成功后可能变（换了一条路由、校准了时钟）。 */
export interface ConnectorInfo {
  /** 这次连上用的路由。 */
  route: Route | null;
  /** 对方时间减去本机时间。设备证明的签发时间要按对方的时间写。 */
  clockOffsetMs: number;
  /** 这条连接真正持有的作用域（第二次 hello 里的）。 */
  scopes: readonly string[];
  sessionId: string | null;
  /**
   * 最近一轮里最要紧的那个原因；连上之后是 null。
   * 几条路由各因为不同的事不行时，取最值得先处理的那个：连到了别的环境 > 要重新配对 > 没有路由 > 连不上。
   */
  lastFailure: ConnectError | null;
  /** 最近一轮里每条路由的结局，按试的先后。 */
  attempts: RouteAttempt[];
}
