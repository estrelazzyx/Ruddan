/**
 * 握手用的几个小件：等服务端的 hello、远程连接交出票据、把这两步串起来的完整握手。
 * 契约 v1：连接建立后服务端立刻发 { method: 'hello', params: ServerHello }；
 * 客户端先看它，再决定调用哪些方法（implemented 是这个服务端真正实现了的方法）。
 * 远程连接在 session.open 通过之后会再收到一次 hello，那一次才带这条连接真正的作用域（协同板第 25 节）。
 */
import { PROTOCOL_VERSION, SCOPES, type RpcMethodName, type Scope, type ServerHello, type SessionInfo } from '@marina/contracts';
import type { HandshakeContext } from './connection.ts';
import { defaultClearTimer, defaultSetTimer } from './timers.ts';
import { PortError, type CallKind, type TimerClearer, type TimerSetter } from './types.ts';

/** 直接把它当 createConnection 的握手钩子用：handshake: waitForHello。 */
export type HelloContext = HandshakeContext;

/** openSession 需要的最小调用入口。RpcClient 与 RpcConnection 都满足它。 */
export interface RpcCaller {
  request(method: string, params?: unknown, kind?: CallKind): Promise<unknown>;
}

export interface HelloOptions {
  /** 期望的线协议版本，默认与打包进来的契约一致。不一致即握手失败，不带着未知版本往下走。 */
  protocol?: number;
  /** 等 hello 的上限。服务端连上就发，所以默认 5 秒；0 表示不设。 */
  timeoutMs?: number;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
}

const KNOWN_SCOPES: ReadonlySet<string> = new Set<string>(SCOPES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? [...(value as string[])] : null;
}

/** 作用域列表：只认契约里有的那几个值，遇到不认识的就当整份不合法。 */
function scopeList(value: unknown): Scope[] | null {
  if (!Array.isArray(value)) return null;
  const scopes: Scope[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !KNOWN_SCOPES.has(item)) return null;
    scopes.push(item as Scope);
  }
  return scopes;
}

/**
 * 只留下契约里有的字段。hello 里的名字会显示在界面上，作用域会拿来做判断，
 * 所以形状不对就当没收到，不把对端的原样对象往下传。
 */
export function asHello(params: unknown): ServerHello | null {
  if (!isRecord(params)) return null;
  const { protocol, version, environmentId, name, sessionId } = params;
  const scopes = scopeList(params['scopes']);
  const implemented = stringList(params['implemented']);
  if (typeof protocol !== 'number' || !Number.isInteger(protocol) || protocol < 1) return null;
  if (typeof environmentId !== 'string' || environmentId === '') return null;
  if (scopes === null || implemented === null) return null;
  return {
    protocol,
    version: typeof version === 'string' ? version : '',
    environmentId,
    name: typeof name === 'string' ? name : '',
    scopes,
    sessionId: typeof sessionId === 'string' ? sessionId : null,
    implemented,
  };
}

export type HelloErrorReason = 'bad_hello' | 'protocol_mismatch' | 'timeout';

/**
 * 等 hello 时的握手失败。还是 PortError（code 为 handshake），多带一个 reason：
 * 协议版本对不上时重试没有用，调用方要据此刻停下并提示升级（@marina/connect 这么用）。
 */
export class HelloError extends PortError {
  readonly reason: HelloErrorReason;

  constructor(reason: HelloErrorReason, message: string) {
    super('handshake', message);
    this.reason = reason;
  }
}

/**
 * 等服务端的 hello，并核对协议版本。可以直接当握手钩子用：
 *
 *   let hello: ServerHello | null = null;
 *   createConnection({ dial, handshake: async (context) => { hello = await waitForHello(context); } })
 *
 * 连接被放弃（对端断开、本方关闭）或超时都会以明确的错误结束，不会让握手一直挂着。
 */
export function waitForHello(context: HelloContext, options: HelloOptions = {}): Promise<ServerHello> {
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const expected = options.protocol ?? PROTOCOL_VERSION;
  const timeoutMs = options.timeoutMs ?? 5_000;
  return new Promise<ServerHello>((resolve, reject) => {
    let done = false;
    let timer: unknown;
    const stopNotification = context.rpc.onNotification((notification) => {
      if (done || notification.method !== 'hello') return;
      const hello = asHello(notification.params);
      finish();
      if (hello === null) {
        reject(new HelloError('bad_hello', '服务端的 hello 不符合约定'));
        return;
      }
      if (hello.protocol !== expected) {
        reject(
          new HelloError(
            'protocol_mismatch',
            `服务端的线协议是第 ${hello.protocol} 版，这里是第 ${expected} 版；请把两端升到同一版本`,
          ),
        );
        return;
      }
      resolve(hello);
    });
    // 连接被放弃（对端断开，或本方在握手期间关闭）时立刻结束，不等超时。
    void context.closed.then((reason) => {
      if (done) return;
      finish();
      reject(
        reason === null
          ? new PortError('offline', '连接在握手完成之前被关闭')
          : new PortError(
              'disconnected',
              reason.detail === '' ? '连接在握手完成之前断开' : `连接在握手完成之前断开：${reason.detail}`,
            ),
      );
    });
    function finish(): void {
      done = true;
      stopNotification();
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
    }
    if (timeoutMs > 0) {
      timer = setTimer(() => {
        if (done) return;
        finish();
        reject(new HelloError('timeout', '等服务端的 hello 超时'));
      }, timeoutMs);
    }
  });
}

/**
 * 远程连接把一次性票据交给服务端所用的方法（契约 v1：session.open，鉴权级别 bootstrap）。
 * satisfies 由编译器核对这个方法确实在契约的方法表里；契约改名时这里编译不过。
 */
export const SESSION_OPEN_METHOD = 'session.open' as const satisfies RpcMethodName;

/**
 * 远程连接交出票据：票据放在请求体里，换回这条连接对应的会话。
 * 票据不进 URL（FR-RMT-07）。握手通过之前，远程连接只能调用白名单里的几个方法。
 * 票据一次性、60 秒有效，所以每次重连都要换一张新的。
 */
export async function openSession(rpc: RpcCaller, ticket: string): Promise<SessionInfo> {
  const result: unknown = await rpc.request(SESSION_OPEN_METHOD, { ticket }, 'read');
  const session = isRecord(result) ? result['session'] : null;
  if (!isRecord(session) || typeof session['id'] !== 'string' || scopeList(session['scopes']) === null) {
    throw new PortError('protocol', `${SESSION_OPEN_METHOD} 的返回不符合约定`);
  }
  return session as unknown as SessionInfo;
}

export interface RemoteHandshakeResult {
  /** 第一次 hello：还没有鉴权，只说明服务端是谁、实现了哪些方法。sessionId 为 null、scopes 为空。 */
  first: ServerHello;
  /** 以第二次 hello 为准：sessionId 与 scopes 是这条连接真正持有的。 */
  hello: ServerHello;
  session: SessionInfo;
}

/** 票据：给一个字符串，或者给一个函数（每次握手现换一张）。 */
export type TicketSource = string | (() => string | Promise<string>);

export interface RemoteHandshakeOptions extends HelloOptions {
  /**
   * 收到第一次 hello 之后、换票据之前要做的事（它返回之后才去取票据、交票据）：
   * 读环境描述、核对对方是不是预期的环境、校准时钟（FR-SEC-07）。
   * 抛错即握手失败，这时长效令牌与设备证明都还没有发出去。
   */
  prepare?: (hello: ServerHello) => Promise<void>;
}

/**
 * 远程连接的完整握手：等第一次 hello → （prepare）→ 交出票据 → 等第二次 hello（以它为准）。
 *
 *   createConnection({ dial, handshake: (context) => remoteHandshake(context, () => 换一张票据(), { prepare }) })
 *
 * 换票据要用长效令牌与设备私钥，那是对端身份的前提：所以先跑 prepare（读环境描述、核对身份、校准时钟），
 * 通过之后才取票据。这几样要凭据，属于调用方；@marina/connect 把它们串好了。
 */
export async function remoteHandshake(
  context: HelloContext,
  ticket: TicketSource,
  options: RemoteHandshakeOptions = {},
): Promise<RemoteHandshakeResult> {
  // 第一次 hello：这时还没有鉴权，它只说明服务端是谁、实现了哪些方法。
  const first = await waitForHello(context, options);
  // 先挂上对第二次 hello 的监听，再去交票据：服务端在交接通过之后立刻就发，等响应回来再挂可能已经晚了。
  const upgraded = waitForHello(context, options);
  // 票据被拒、或 prepare 就失败了，都不会有第二次 hello。连接随后会被关闭，上面那个等待随之结束；这里接住它的拒绝，免得没人处理。
  upgraded.catch(() => {});
  if (options.prepare !== undefined) await options.prepare(first);
  const value = typeof ticket === 'function' ? await ticket() : ticket;
  const session = await openSession(context.rpc, value);
  const hello = await upgraded;
  return { first, hello, session };
}
