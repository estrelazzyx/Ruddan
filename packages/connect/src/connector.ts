/**
 * 连接器：把一个环境的路由、凭据、规划器接到一条长连接上。
 *
 * 长连接本身归 @marina/client-runtime（单一重试主体、带抖动的封顶退避、不重放写操作）。这里只管两件事：
 *
 * 1. **这一轮拨哪条路由**（FR-RMT-08）。每轮重新问规划器：优先级高的在前，刚失败过的让位，被跳过的写明原因。
 *    一条打不开就接着试下一条；打开之后握手不行的，记一次失败，下一轮它会让位。
 *    所以局域网那一条断了、组网那一条照常能用（FR-RMT-18 的直连部分；中继是 P1，还没做）。
 *
 * 2. **握手里凭据怎么走**（FR-SEC-07、FR-RMT-07）。每条连接都是：
 *
 *        连上 → 第一次 hello → env.describe 并核对是不是预期的环境 → 换票据（这里才发出长效令牌）→ 交票据 → 第二次 hello
 *
 *    核对不过就在原地停住，令牌一个字节都不发。每条路由、每一次重连都重新核对一遍，因为地址背后是谁会变。
 *
 * **连接器不会自己放弃。** 原因如实放在 info().lastFailure 里：要重新配对、连到了别的环境、版本对不上，
 * 这些重试确实没有用，但修好之后（重新配对、改路由）不用重启，下一轮自然就通，所以只是按退避放慢，不停下。
 */
import {
  createConnection,
  createWebSocketTransport,
  remoteHandshake,
  type Backoff,
  type HandshakeContext,
  type RpcConnection,
  type TimerClearer,
  type TimerSetter,
  type WireTransport,
} from '@marina/client-runtime';
import { toConnectError } from './errors.ts';
import { requestTicket } from './pairing.ts';
import { createRoutePlanner, type RoutePlan, type RoutePlanner } from './planner.ts';
import { DEFAULT_OPEN_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, DESCRIBE_METHOD, hostOf, type TransportFactory } from './preauth.ts';
import { describeRoute } from './route.ts';
import { codeOfProblem, verifyDescriptor, type Verification } from './verify.ts';
import {
  ConnectError,
  type ConnectErrorCode,
  type ConnectorInfo,
  type ConnectorState,
  type Route,
  type RouteAttempt,
  type RemoteCredential,
} from './types.ts';

const defaultTransport: TransportFactory = (url, openTimeoutMs) => createWebSocketTransport(url, { openTimeoutMs });

export interface ConnectorOptions {
  /** 预期的环境标识：握手时拿它核对对方。 */
  environmentId: string;
  /** 这个环境此刻的路由。每轮拨号都重新问，所以运行中加的路由立刻生效。 */
  routes: () => readonly Route[];
  /** 凭据。每轮重新问：运行中重新配对，下一轮就用新的。 */
  credential: () => RemoteCredential | null;
  planner?: RoutePlanner;
  /** SSH 路由此刻能拨的地址；隧道没起来返回 null。不给它时 SSH 路由拨不了。 */
  tunnelUrl?: (route: Route) => Promise<string | null>;
  createTransport?: TransportFactory;
  openTimeoutMs?: number;
  helloTimeoutMs?: number;
  /** 时钟差超过多少算问题。默认 5 分钟。 */
  maxSkewMs?: number;
  now?: () => number;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
  backoff?: Backoff;
  autoConnect?: boolean;
}

export interface Connector {
  readonly environmentId: string;
  /** 长连接。界面上要调的方法都从它走；状态、健康、通知也在它上面。 */
  readonly connection: RpcConnection;
  connect(): void;
  close(): void;
  state(): ConnectorState;
  info(): ConnectorInfo;
  /** 规划器此刻的决定：先试谁、谁在歇、谁不能用。 */
  plan(): RoutePlan;
  onState(handler: (state: ConnectorState) => void): () => void;
  onInfo(handler: (info: ConnectorInfo) => void): () => void;
}

interface Active {
  route: Route;
  address: string;
  startedAt: number;
}

/** 失败有多要紧：数大的先处理。 */
const SEVERITY: Readonly<Record<ConnectErrorCode, number>> = {
  wrong_environment: 6,
  protocol_mismatch: 6,
  session_rejected: 5,
  no_credential: 5,
  transport_downgrade: 5,
  no_route: 4,
  clock_skew: 3,
  tunnel: 2,
  tailscale: 2,
  invalid_route: 2,
  bad_descriptor: 2,
  pairing_rejected: 1,
  not_found: 1,
  conflict: 1,
  storage: 1,
  unreachable: 0,
};

function failureState(code: ConnectErrorCode | undefined): ConnectorState {
  switch (code) {
    case 'no_credential':
    case 'session_rejected':
      return 'needs_pairing';
    case 'wrong_environment':
      return 'wrong_environment';
    case 'protocol_mismatch':
      return 'protocol_mismatch';
    case 'no_route':
      return 'unroutable';
    default:
      return 'offline';
  }
}

/** 几个原因里取最要紧的；一样要紧取后来的。 */
function worse(current: ConnectError | null, next: ConnectError): ConnectError {
  if (current === null) return next;
  return SEVERITY[next.code] >= SEVERITY[current.code] ? next : current;
}

export function createConnector(options: ConnectorOptions): Connector {
  const now = options.now ?? Date.now;
  const planner = options.planner ?? createRoutePlanner({ now });
  const openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
  const helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const createTransport = options.createTransport ?? defaultTransport;
  const setTimer = options.setTimer;
  const clearTimer = options.clearTimer;

  let info: ConnectorInfo = { route: null, clockOffsetMs: 0, scopes: [], sessionId: null, lastFailure: null, attempts: [] };
  let userClosed = !(options.autoConnect ?? true);
  let active: Active | null = null;
  /** 这一轮到目前最要紧的原因。 */
  let cycleFailure: ConnectError | null = null;
  const stateHandlers = new Set<(state: ConnectorState) => void>();
  const infoHandlers = new Set<(next: ConnectorInfo) => void>();

  const emitState = (): void => {
    if (connection === undefined) return;
    for (const handler of stateHandlers) handler(state());
  };
  const emitInfo = (): void => {
    for (const handler of infoHandlers) handler(info);
  };
  const note = (route: Route, failure: ConnectError): void => {
    cycleFailure = worse(cycleFailure, failure);
    const attempt: RouteAttempt = { routeId: route.id, route: describeRoute(route), at: now(), code: failure.code, message: failure.message };
    info = { ...info, lastFailure: cycleFailure, attempts: [...info.attempts, attempt] };
    emitInfo();
  };

  function state(): ConnectorState {
    switch (connection.status) {
      case 'connecting':
        return 'connecting';
      case 'connected':
        return 'online';
      case 'closed':
        return userClosed ? 'closed' : failureState(info.lastFailure?.code);
      default:
        return failureState(info.lastFailure?.code);
    }
  }

  const dial = async (): Promise<WireTransport> => {
    // 一轮开始：之前每条路由的结局清掉，重新记。
    cycleFailure = null;
    info = { ...info, attempts: [], lastFailure: null };
    const credential = options.credential();
    if (credential === null) {
      const failure = new ConnectError('no_credential', '这个环境还没有配对：先运行 marina pair', true);
      info = { ...info, lastFailure: failure };
      emitInfo();
      throw failure;
    }
    const plan = planner.plan(options.routes(), { minTransport: credential.minTransport });
    const candidates = [...plan.preferred, ...plan.fallback];
    if (candidates.length === 0) {
      const detail = plan.skipped.map((item) => `${describeRoute(item.route)}不能用：${item.message}`).join('；');
      const message =
        detail === ''
          ? '这个环境还没有路由：先用 marina env add 加一条（地址，或 user@host）'
          : `这个环境没有能用的路由。${detail}`;
      const failure = new ConnectError('no_route', message, true);
      info = { ...info, lastFailure: failure };
      emitInfo();
      throw failure;
    }
    for (const planned of candidates) {
      const route = planned.route;
      let address: string | null = route.url;
      if (route.kind === 'ssh') {
        address = options.tunnelUrl === undefined ? null : await tunnelAddressOf(options.tunnelUrl, route);
        if (address === null) {
          planner.recordFailure(route.id);
          note(route, new ConnectError('tunnel', 'SSH 隧道没有起来'));
          continue;
        }
      } else if (address === null) {
        planner.recordFailure(route.id);
        note(route, new ConnectError('invalid_route', '这条路由没有地址'));
        continue;
      }
      const transport = createTransport(address, openTimeoutMs);
      try {
        await transport.open();
      } catch (error) {
        planner.recordFailure(route.id);
        note(
          route,
          new ConnectError('unreachable', `连不上：${error instanceof Error ? error.message : String(error)}`),
        );
        continue;
      }
      active = { route, address, startedAt: now() };
      return transport;
    }
    throw cycleFailure ?? new ConnectError('unreachable', '没有可用的路由');
  };

  const handshake = async (context: HandshakeContext): Promise<void> => {
    const current = active;
    const credential = options.credential();
    if (current === null || credential === null) {
      throw new ConnectError('no_credential', '这个环境还没有配对：先运行 marina pair', true);
    }
    let skewMs = 0;
    try {
      const result = await remoteHandshake(
        context,
        async () => (await requestTicket(context.rpc, credential, { skewMs, now })).ticket,
        {
          timeoutMs: helloTimeoutMs,
          setTimer,
          clearTimer,
          // 先核对对方，再取票据。这一步失败时长效令牌与设备证明都还没有离开本机。
          prepare: async (first) => {
            if (!first.implemented.includes(DESCRIBE_METHOD)) {
              throw new ConnectError('protocol_mismatch', '对方不支持远程连接（没有 env.describe）：它可能不是 Ruddan 的远程网关，或者版本太旧', true);
            }
            const raw: unknown = await context.rpc.request(DESCRIBE_METHOD, undefined, 'read');
            const verification: Verification = verifyDescriptor(raw, {
              expectedEnvironmentId: options.environmentId,
              helloEnvironmentId: first.environmentId,
              now,
              maxSkewMs: options.maxSkewMs,
            });
            if (!verification.ok) {
              throw new ConnectError(codeOfProblem(verification.problem), `${verification.message}。${verification.fix}`, true);
            }
            skewMs = verification.skewMs;
          },
        },
      );
      planner.recordSuccess(current.route.id, now() - current.startedAt);
      info = {
        route: current.route,
        clockOffsetMs: skewMs,
        scopes: result.hello.scopes,
        sessionId: result.hello.sessionId,
        lastFailure: null,
        attempts: [],
      };
      emitInfo();
    } catch (error) {
      planner.recordFailure(current.route.id);
      const failure = toConnectError(error, 'unreachable', `握手没有完成：${error instanceof Error ? error.message : String(error)}`);
      note(current.route, failure);
      throw failure;
    }
  };

  const connection: RpcConnection = createConnection({
    dial,
    handshake,
    backoff: options.backoff,
    now,
    setTimer,
    clearTimer,
    autoConnect: options.autoConnect ?? true,
  });
  connection.onStatus(() => emitState());

  return {
    environmentId: options.environmentId,
    connection,

    connect() {
      userClosed = false;
      connection.connect();
    },

    close() {
      userClosed = true;
      connection.close();
    },

    state,

    info: () => ({ ...info }),

    plan: () => planner.plan(options.routes(), { minTransport: options.credential()?.minTransport }),

    onState(handler) {
      stateHandlers.add(handler);
      return () => {
        stateHandlers.delete(handler);
      };
    },

    onInfo(handler) {
      infoHandlers.add(handler);
      return () => {
        infoHandlers.delete(handler);
      };
    },
  };
}

async function tunnelAddressOf(
  tunnelUrl: (route: Route) => Promise<string | null>,
  route: Route,
): Promise<string | null> {
  try {
    return await tunnelUrl(route);
  } catch {
    return null;
  }
}
