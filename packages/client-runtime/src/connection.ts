import { createBackoff, type Backoff } from './backoff.ts';
import { createRpcClient, type RpcClient, type RpcClientOptions } from './rpc.ts';
import { defaultClearTimer, defaultSetTimer } from './timers.ts';
import {
  PortError,
  type CallKind,
  type PortNotification,
  type PortStatus,
  type RpcPort,
  type TimerClearer,
  type TimerSetter,
  type TransportHealth,
} from './types.ts';
import type { CloseReason, WireTransport } from './transport.ts';

export interface HandshakeContext {
  /** 绑定在这条新连接上的 RPC 客户端。握手可以用它发请求，也可以直接用 transport 发原始帧。 */
  rpc: RpcClient;
  transport: WireTransport;
  /**
   * 这条连接被放弃时结束：对端断开给出原因，本方关闭给出 null。
   * 握手用它及时退出，不必等到自己的超时。
   */
  closed: Promise<CloseReason | null>;
}

export interface ConnectionOptions {
  /** 建立一条新的传输。打不开就 reject。 */
  dial: () => Promise<WireTransport>;
  /**
   * 传输打开之后、第一次调用之前要完成的握手。抛错即视为这条连接失败，进入退避。
   * 没有提供时，传输打开就算连上。可以直接写 handshake: waitForHello（见 hello.ts）。
   */
  handshake?: (context: HandshakeContext) => Promise<unknown>;
  /** 仅使用无副作用的只读方法。收到正常业务帧时推迟探测。 */
  probe?: { method: string; idleMs: number; timeoutMs: number; onTimeout?: () => void };
  handshakeTimeoutMs?: number;
  backoff?: Backoff;
  rpc?: Pick<RpcClientOptions, 'timeoutMs'>;
  now?: () => number;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
  /** 创建时是否自动开始连接。默认 true。 */
  autoConnect?: boolean;
}

/**
 * 一个环境的连接。它是 RpcPort 的实现：同一时刻只有一个重试主体，带封顶指数退避；
 * 写调用在断线时以明确的错误失败，绝不自动重发（FR-RMT-16）。
 */
export interface RpcConnection extends RpcPort {
  onNotification(handler: (notification: PortNotification) => void): () => void;
  onHealth(handler: (health: TransportHealth) => void): () => void;
  health(): TransportHealth;
  readonly status: PortStatus;
  /** 开始（或被 close 之后再开始）尝试连接。 */
  connect(): void;
  /** 不等退避，立刻重试一次；已连接时只触发一次可选的连通性检查。 */
  connectNow(): void;
  /** 主动关闭。之后不再重连，除非再调用 connect。 */
  close(): void;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createConnection(options: ConnectionOptions): RpcConnection {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const backoff = options.backoff ?? createBackoff();

  let status: PortStatus = 'closed';
  let userClosed = true;
  let attempting = false;
  let transport: WireTransport | null = null;
  let rpc: RpcClient | null = null;
  let retryTimer: unknown;
  let watchdog: unknown;
  let probing = false;

  function cancelWatchdog(): void {
    if (watchdog !== undefined) clearTimer(watchdog);
    watchdog = undefined;
    probing = false;
  }

  function scheduleProbe(delay: number): void {
    cancelWatchdog();
    watchdog = setTimer(() => {
      const probe = options.probe;
      if (!probe || status !== 'connected') return;
      const idle = now() - (health.lastFrameAt ?? 0);
      if (idle >= 0 && idle < probe.idleMs) scheduleProbe(probe.idleMs - idle);
      else checkConnection();
    }, delay);
  }

  function checkConnection(): void {
    const probe = options.probe;
    const mine = transport;
    const client = rpc;
    if (!probe || !mine || !client || probing || status !== 'connected') return;
    cancelWatchdog();
    probing = true;
    const expire = () => {
      if (transport !== mine || !probing) return;
      lost('连接探测超时');
      mine.close();
      probe.onTimeout?.();
    };
    watchdog = setTimer(expire, probe.timeoutMs);
    const answered = () => {
      if (transport === mine && probing) scheduleProbe(probe.idleMs);
    };
    void client.request(probe.method, {}, 'read').then(answered, error => {
      // 明确的远端错误同样证明这条链路能够往返。
      if (error instanceof PortError && error.code === 'remote') answered();
      else expire();
    });
  }
  // 当前这条连接的「被放弃」开关：断开、握手失败后清理、本方关闭时先调用它，挂在连接上的等待立刻结束。
  let abandonHandshake: ((reason: CloseReason | null) => void) | null = null;
  let health: TransportHealth = {
    state: 'never',
    failures: 0,
    lastConnectedAt: null,
    lastFrameAt: null,
    lastError: null,
    nextRetryAt: null,
  };

  const statusHandlers = new Set<(next: PortStatus) => void>();
  const healthHandlers = new Set<(next: TransportHealth) => void>();
  const notificationHandlers = new Set<(notification: PortNotification) => void>();
  // 每条连接自己的 RpcClient 都把通知转到这一个入口，使用者不必关心连接换了。
  const forwardNotification = (notification: PortNotification): void => {
    for (const handler of notificationHandlers) handler(notification);
  };

  function setStatus(next: PortStatus): void {
    if (status === next) return;
    status = next;
    for (const handler of statusHandlers) handler(next);
  }

  function setHealth(patch: Partial<TransportHealth>): void {
    health = { ...health, ...patch };
    for (const handler of healthHandlers) handler(health);
  }

  function cancelRetry(): void {
    if (retryTimer === undefined) return;
    clearTimer(retryTimer);
    retryTimer = undefined;
  }

  function scheduleRetry(): void {
    if (userClosed) return;
    const delay = backoff.next();
    setHealth({ nextRetryAt: now() + delay });
    retryTimer = setTimer(() => {
      retryTimer = undefined;
      void attempt();
    }, delay);
  }

  /** 放弃当前这条连接：未完成的请求以明确的错误结束，进行中的握手也被叫停。 */
  function settleOpen(): void {
    cancelWatchdog();
    const current = rpc;
    const abandon = abandonHandshake;
    rpc = null;
    transport = null;
    abandonHandshake = null;
    abandon?.(null);
    current?.settle();
  }

  /** 连上之后断掉：记一次失败，进入退避。 */
  function lost(detail: string): void {
    settleOpen();
    setHealth({ failures: health.failures + 1, lastError: detail });
    if (userClosed) {
      setStatus('closed');
      setHealth({ state: 'closed', nextRetryAt: null });
      return;
    }
    setStatus('reconnecting');
    setHealth({ state: 'reconnecting' });
    scheduleRetry();
  }

  async function attempt(): Promise<void> {
    // 单一重试主体：同一时刻只允许一个连接尝试。
    if (attempting || userClosed) return;
    attempting = true;
    const phase: PortStatus = health.lastConnectedAt === null ? 'connecting' : 'reconnecting';
    setStatus(phase);
    setHealth({ state: phase, nextRetryAt: null });
    // onClose 可能先于握手失败触发，用它避免对同一次断开安排两次重试。
    const token = { lost: false };
    let wire: WireTransport | null = null;
    try {
      wire = await options.dial();
      const mine = wire;
      if (userClosed) {
        mine.close();
        return;
      }
      const client = createRpcClient({ transport: mine, timeoutMs: options.rpc?.timeoutMs, setTimer, clearTimer });
      client.onNotification(forwardNotification);
      transport = mine;
      rpc = client;
      let abandon: (reason: CloseReason | null) => void = () => {};
      const closed = new Promise<CloseReason | null>((resolve) => {
        abandon = resolve;
      });
      // 这条连接被放弃（对端断开、握手失败后清理、本方关闭）时叫停挂在它上面的等待。
      // 握手成功之后也不摘掉：之后这条连接断开或被关闭时，等在 closed 上的东西同样要结束。
      abandonHandshake = abandon;
      mine.onFrame((frame) => {
        if (transport !== mine) return;
        setHealth({ lastFrameAt: now() });
        client.handleFrame(frame);
      });
      mine.onClose((reason) => {
        if (transport !== mine) return;
        token.lost = true;
        // settleOpen 会把 abandonHandshake 清掉，所以先叫停，再走 lost。
        abandon(reason);
        lost(reason.detail === '' ? reason.code : reason.detail);
      });
      // 握手完成之前不算连上：远程连接在这一步带上票据。
      if (options.handshake !== undefined) {
        const limit = options.handshakeTimeoutMs;
        if (limit !== undefined && limit > 0) {
          watchdog = setTimer(() => {
            if (transport !== mine) return;
            token.lost = true;
            lost('连接握手超时');
            mine.close();
            options.probe?.onTimeout?.();
          }, limit);
        }
        await Promise.race([
          options.handshake({ rpc: client, transport: mine, closed }),
          // 握手自己不退出，也不能拖住之后的重连：连接都没了，握手就算失败。
          closed.then((reason) => {
            throw new PortError(
              'offline',
              reason === null ? '连接在握手完成之前被关闭' : `连接在握手完成之前断开：${reason.detail}`,
            );
          }),
        ]);
      }
      if (transport !== mine || userClosed) return;
      cancelWatchdog();
      if (options.probe) scheduleProbe(options.probe.idleMs);
      backoff.reset();
      setHealth({
        state: 'connected',
        failures: 0,
        lastConnectedAt: now(),
        lastFrameAt: now(),
        lastError: null,
        nextRetryAt: null,
      });
      setStatus('connected');
    } catch (error) {
      if (wire !== null && transport === wire) {
        settleOpen();
        wire.close();
      }
      if (userClosed || token.lost) return;
      setHealth({ failures: health.failures + 1, lastError: describe(error) });
      setStatus('reconnecting');
      setHealth({ state: 'reconnecting' });
      scheduleRetry();
    } finally {
      attempting = false;
    }
  }

  // 默认创建即开始连接。
  if (options.autoConnect ?? true) {
    userClosed = false;
    void attempt();
  }

  return {
    get status() {
      return status;
    },

    call(method, params, kind = 'read') {
      // 没连上时立刻失败，不排队：排队再补发就等于重放了写操作。
      const client = rpc;
      if (client === null || status !== 'connected') {
        return Promise.reject(
          new PortError('offline', kind === 'write' ? '没有连接，这次写操作没有发出去' : '没有连接'),
        );
      }
      return client.request(method, params, kind);
    },

    onNotification(handler) {
      notificationHandlers.add(handler);
      return () => {
        notificationHandlers.delete(handler);
      };
    },

    onEvent(handler) {
      notificationHandlers.add(handler);
      return () => {
        notificationHandlers.delete(handler);
      };
    },

    onStatus(handler) {
      statusHandlers.add(handler);
      return () => {
        statusHandlers.delete(handler);
      };
    },

    onHealth(handler) {
      healthHandlers.add(handler);
      return () => {
        healthHandlers.delete(handler);
      };
    },

    health: () => health,

    connect() {
      // 已经连着、正在尝试、或在等退避：不重复拨号（单一重试主体）。关闭之后才能重新开始。
      if (!userClosed) return;
      userClosed = false;
      void attempt();
    },

    connectNow() {
      if (status === 'connected') return checkConnection();
      if (attempting) return;
      cancelRetry();
      backoff.reset();
      userClosed = false;
      void attempt();
    },

    close() {
      userClosed = true;
      cancelRetry();
      const current = transport;
      settleOpen();
      // 它的 onClose 会因为「已不是当前连接」而被忽略。
      current?.close();
      setStatus('closed');
      setHealth({ state: 'closed', nextRetryAt: null });
    },
  };
}
