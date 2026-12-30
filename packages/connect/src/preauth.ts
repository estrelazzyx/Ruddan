/**
 * 握手之前的那一段连接：连上 → 等第一次 hello → 可以调白名单里的几个方法
 * （env.describe、env.pair.redeem、env.pair.claim、session.ticket，见契约 METHOD_META 里 access 为 bootstrap 与 public 的）。
 *
 * 探测与配对用它：开一条、做完、关掉，不留长连接。长连接归 connector.ts，只借用这里的环境核实。
 * 这一段里**先读环境描述、核对对方**，通过之后才发送配对码或长效令牌（FR-SEC-07）。
 */
import {
  createRpcClient,
  createWebSocketTransport,
  HelloError,
  PortError,
  waitForHello,
  type CloseReason,
  type RpcClient,
  type TimerClearer,
  type TimerSetter,
  type WireTransport,
} from '@marina/client-runtime';
import type { RpcMethodName, ServerHello } from '@marina/contracts';
import { ConnectError } from './types.ts';
import { toConnectError } from './errors.ts';
import { verifyDescriptor, type Verification, type VerifyOptions } from './verify.ts';

export const DESCRIBE_METHOD = 'env.describe' as const satisfies RpcMethodName;

export type TransportFactory = (url: string, openTimeoutMs: number) => WireTransport;

export interface PreAuthOptions {
  /** 建立连接的上限。默认 5 秒：一台睡着或不在网内的机器不该让整个探测等上一分钟。 */
  openTimeoutMs?: number;
  /** 等 hello 与等回答的上限。默认 5 秒。 */
  timeoutMs?: number;
  createTransport?: TransportFactory;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
}

export interface PreAuthSession {
  /** 第一次 hello：未鉴权，sessionId 为 null、scopes 为空。 */
  hello: ServerHello;
  /** 只用来调白名单里的方法。调别的会被服务端拒绝，并可能直接断开。 */
  rpc: RpcClient;
  /** 读环境描述并核对。不 ok 时不要发送任何凭据。 */
  describe(options?: VerifyOptions): Promise<Verification>;
  close(): void;
}

export const DEFAULT_OPEN_TIMEOUT_MS = 5_000;
export const DEFAULT_TIMEOUT_MS = 5_000;

const defaultTransport: TransportFactory = (url, openTimeoutMs) => createWebSocketTransport(url, { openTimeoutMs });

export function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/**
 * 连不上时给人看的话。传输层只给得出「对端关了连接」或「超时」，所以按这两种各给一句最可能的原因，
 * 不装作知道是哪一种（FR-OPS-09：原因说得清、有得修）。
 */
export function openHint(detail: string): string {
  if (/超时|timeout/i.test(detail)) {
    return `${detail}。对方没有回应：可能没开机、在睡觉，或者不在这个网络里`;
  }
  return `${detail}。对方没有接受连接：可能没打开「网络访问」、端口不对，或者那个端口上不是 Ruddan 的远程网关（默认 47101）`;
}

export function openPreAuth(url: string, options: PreAuthOptions = {}): Promise<PreAuthSession> {
  const openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const setTimer = options.setTimer;
  const clearTimer = options.clearTimer;
  const transport = (options.createTransport ?? defaultTransport)(url, openTimeoutMs);
  const fail = (code: 'unreachable' | 'protocol_mismatch', detail: string, permanent = false): ConnectError =>
    new ConnectError(code, `${hostOf(url)}：${detail}`, permanent);

  return transport.open().then(
    () => {
      const rpc = createRpcClient({ transport, timeoutMs, setTimer, clearTimer });
      let abandon: (reason: CloseReason | null) => void = () => {};
      const closed = new Promise<CloseReason | null>((resolve) => {
        abandon = resolve;
      });
      transport.onFrame(rpc.handleFrame);
      transport.onClose((reason) => {
        abandon(reason);
        rpc.settle();
      });
      const close = (): void => {
        abandon(null);
        rpc.settle();
        transport.close();
      };

      return waitForHello({ rpc, transport, closed }, { timeoutMs, setTimer, clearTimer }).then(
        (hello) => ({
          hello,
          rpc,
          async describe(verifyOptions: VerifyOptions = {}) {
            const raw: unknown = await rpc.request(DESCRIBE_METHOD, undefined, 'read').catch((error: unknown) => {
              throw toConnectError(error, 'unreachable', '读不到环境描述');
            });
            const verification = verifyDescriptor(raw, { helloEnvironmentId: hello.environmentId, ...verifyOptions });
            if (!verification.ok && verification.problem === 'malformed') {
              throw new ConnectError('bad_descriptor', `${verification.message}；${verification.fix}`, true);
            }
            return verification;
          },
          close,
        }),
        (error: unknown) => {
          close();
          if (error instanceof HelloError && error.reason === 'protocol_mismatch') {
            throw fail('protocol_mismatch', error.message, true);
          }
          if (error instanceof PortError && error.code === 'handshake') {
            throw fail('unreachable', `${error.message}。确认地址与端口指向 Ruddan 的远程网关（默认 47101）`);
          }
          throw toConnectError(error, 'unreachable', `连接在对方回应之前就断了：${error instanceof Error ? error.message : String(error)}`);
        },
      );
    },
    (error: unknown) => {
      throw fail('unreachable', `连不上：${openHint(error instanceof Error ? error.message : String(error))}`);
    },
  );
}

/** 只读环境描述，读完就关：给「加路由之前先看看对面是谁」用。 */
export async function probeEnvironment(
  url: string,
  options: PreAuthOptions & VerifyOptions = {},
): Promise<{ hello: ServerHello; descriptor: Verification }> {
  const { expectedEnvironmentId, now, maxSkewMs, ...preAuth } = options;
  const session = await openPreAuth(url, preAuth);
  try {
    const descriptor = await session.describe({ expectedEnvironmentId, now, maxSkewMs });
    return { hello: session.hello, descriptor };
  } finally {
    session.close();
  }
}
