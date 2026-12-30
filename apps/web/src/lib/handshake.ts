/**
 * 远程握手的共用部分（FR-RMT-07）：访客链接与已配对的设备走的是同一套——用凭据换一张一次性票据，
 * 交出去，然后以服务端的第二次 hello 为准。凭据只放在请求帧里，不进地址，也不进日志。
 *
 * 握手工具来自 @marina/client-runtime。
 * 相对路径 import 一律带扩展名。
 */
import { asHello, openSession, PortError, SESSION_OPEN_METHOD, type HandshakeContext } from '@marina/client-runtime';
import type { EnvDescriptor, ServerHello, SessionInfo } from '@marina/contracts';

/**
 * 重试也没用的握手失败：这条凭据已经不能用了，或者对方不是预期的环境。带上原因，
 * 界面据此停止重试并如实说明，而不是一直转圈。
 */
export class FatalHandshakeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'FatalHandshakeError';
    this.code = code;
  }
}

/**
 * 服务端明确说“这个凭据不能再用”的回答（对着真实网关核过，见 apps/server/src/remote/policy.ts）：
 * unauthorized 覆盖令牌不对、链接被关闭、会话被吊销、闲置到期、访客越界；transport_downgrade 是这条通道不够安全。
 * 同一个凭据在同一条通道上重试多少次都一样。
 */
export const DEAD_LINK_CODES: ReadonlySet<string> = new Set(['unauthorized', 'transport_downgrade']);

/** 服务端明确说“这个凭据不能再用”的错误：远程错误，并且带着 DEAD_LINK_CODES 里的一个错误码。 */
export type DeadLinkError = PortError & { readonly remoteCode: string };

export function isDeadLink(error: unknown): error is DeadLinkError {
  return error instanceof PortError && error.code === 'remote' && error.remoteCode !== null && DEAD_LINK_CODES.has(error.remoteCode);
}

export interface AuthenticateResult {
  /** 以它为准的 hello：带着这条连接真正的作用域与会话标识。 */
  hello: ServerHello;
  /** 握手用的会话；这个端口不走握手（本机连接）时为 null。 */
  session: SessionInfo | null;
  /** 远程网关上没有可用的凭据：这条连接什么都做不了，只能先配对（FR-RMT-04）。 */
  unpaired?: boolean;
}

export { SESSION_OPEN_METHOD };

/** 这条连接是不是本机端口：它一连上就带着作用域（本机连接持有全部），用不着握手。 */
export function isLocalHello(hello: ServerHello): boolean {
  return hello.sessionId !== null || hello.scopes.length > 0;
}

/** 第二次 hello 的等待上限：服务端在交接通过之后立刻就发。 */
const UPGRADED_HELLO_TIMEOUT_MS = 5_000;

/**
 * 等交接之后的那一次 hello。头一次 hello 没有会话标识（它要是被重放也一样），交接之后的那一次带着
 * 这条连接的会话标识，所以只认带会话标识的；对不对得上再由调用方核一次。
 * 监听必须在交票据之前挂好：服务端在交接通过之后立刻就发，等响应回来再挂可能已经晚了。
 */
export function listenForUpgradedHello(context: HandshakeContext): { promise: Promise<ServerHello>; cancel: () => void } {
  let stop = (): void => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<ServerHello>((resolve, reject) => {
    stop = context.rpc.onNotification((notification) => {
      if (notification.method !== 'hello') return;
      const hello = asHello(notification.params);
      if (hello === null || hello.sessionId === null) return;
      clearTimeout(timer);
      stop();
      resolve(hello);
    });
    timer = setTimeout(() => {
      stop();
      reject(new PortError('handshake', '服务端没有确认这次交接'));
    }, UPGRADED_HELLO_TIMEOUT_MS);
    context.closed.then((reason) => {
      clearTimeout(timer);
      stop();
      reject(new PortError(reason === null ? 'offline' : 'disconnected', '连接在握手完成之前断开'));
    });
  });
  // 票据就被拒了的话这个等待没人接：先接住，免得变成没人处理的拒绝。
  promise.catch(() => undefined);
  return { promise, cancel: () => { clearTimeout(timer); stop(); } };
}

function isDescriptor(value: unknown): value is EnvDescriptor {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.environmentId === 'string' && typeof record.now === 'number' && Number.isFinite(record.now);
}

/**
 * 读对面是谁（env.describe）。握手之前就能调，不发任何凭据。
 * 服务端连这个都不支持时按协议不兼容处理；连接本身的问题原样抛出，让连接去重试。
 */
export async function describeEnvironment(context: HandshakeContext): Promise<EnvDescriptor> {
  let value: unknown;
  try {
    value = await context.rpc.request('env.describe', {}, 'read');
  } catch (error) {
    if (error instanceof PortError && error.code === 'remote') {
      throw new FatalHandshakeError('protocol', '这个服务端不支持远程握手');
    }
    throw error;
  }
  if (!isDescriptor(value)) throw new FatalHandshakeError('protocol', '服务端没有说明自己是谁');
  return value;
}

/**
 * 对面还是不是当初那个环境（FR-SEC-07）。地址背后是谁会变——路由器把地址分给了另一台机器——
 * 所以存下来的凭据每次要发之前都先核对一遍；不是同一个环境就停在这里，凭据一个字节都不发。
 * 顺带把对面的时钟带回去：设备证明的签发时间要按它写。
 */
export async function assertSameEnvironment(context: HandshakeContext, environmentId: string): Promise<EnvDescriptor> {
  const descriptor = await describeEnvironment(context);
  if (descriptor.environmentId !== environmentId) {
    throw new FatalHandshakeError('wrong_environment', '这个地址上现在是另一个 Ruddan 环境，没有发出任何凭据');
  }
  return descriptor;
}

/** 交出票据，等第二次 hello；两者对不上（不是同一次交接）按协议错误处理。 */
export async function openWithTicket(context: HandshakeContext, ticket: string): Promise<{ hello: ServerHello; session: SessionInfo }> {
  const watch = listenForUpgradedHello(context);
  try {
    const [hello, session] = await Promise.all([watch.promise, openSession(context.rpc, ticket)]);
    if (hello.sessionId !== session.id) throw new FatalHandshakeError('protocol', '服务端确认的不是这次交接的会话');
    return { hello, session };
  } catch (error) {
    // 交接没成：这次等待也就不需要了。
    watch.cancel();
    throw error;
  }
}
