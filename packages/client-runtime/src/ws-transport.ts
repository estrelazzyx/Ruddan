import { defaultClearTimer, defaultSetTimer } from './timers.ts';
import { PortError, type TimerClearer, type TimerSetter } from './types.ts';
import type { CloseReason, WireTransport } from './transport.ts';

/** 第一个处理器登记之前最多攒多少帧。 */
const MAX_EARLY_FRAMES = 64;

export interface WebSocketTransportOptions {
  /** 子协议。 */
  protocols?: string | string[];
  /**
   * 等待打开的上限。默认 10 秒；0 表示不设。
   * 服务端要求握手帧在连接建立后 10 秒内到达，所以打开这一步也不能无限等。
   */
  openTimeoutMs?: number;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
}

/**
 * 用运行时全局的 WebSocket 实现的传输。Node 22 以后与浏览器都自带这个全局，不需要任何依赖。
 * 一条传输只打开一次；重连由上层重新拨号，建立一条新的。
 */
export function createWebSocketTransport(url: string | URL, options: WebSocketTransportOptions = {}): WireTransport {
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const openTimeoutMs = options.openTimeoutMs ?? 10_000;
  const frameHandlers = new Set<(frame: string) => void>();
  const closeHandlers = new Set<(reason: CloseReason) => void>();
  // 第一个处理器登记之前到达的帧先攒着：服务端连上就发 hello，不能因为它到得早而丢掉。
  const earlyFrames: string[] = [];
  let buffering = true;
  let socket: WebSocket | null = null;
  let opened = false;
  let closedByUs = false;

  const open = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      closedByUs = false;
      if (socket !== null) {
        reject(new PortError('offline', '这条传输已经打开过了；重连请重新拨号，建立一条新的'));
        return;
      }
      let instance: WebSocket;
      try {
        instance = new WebSocket(url, options.protocols);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      let settled = false;
      let timer: unknown;
      const cancelTimer = (): void => {
        if (timer === undefined) return;
        clearTimer(timer);
        timer = undefined;
      };
      socket = instance;

      instance.onopen = (): void => {
        if (socket !== instance) return;
        opened = true;
        settled = true;
        cancelTimer();
        resolve();
      };
      // 连接层面的错误由 onclose 收尾。
      instance.onerror = (): void => {};
      instance.onmessage = (event): void => {
        if (socket !== instance) return;
        const data: unknown = event.data;
        // 服务端只发文本帧；二进制帧不是给运行时的，忽略。
        if (typeof data !== 'string') return;
        if (buffering) {
          // 握手前服务端最多发 hello 和已经积压的事件；攒太多说明没人来接，只留前面这些。
          if (earlyFrames.length < MAX_EARLY_FRAMES) earlyFrames.push(data);
          return;
        }
        for (const handler of frameHandlers) handler(data);
      };
      instance.onclose = (event): void => {
        if (socket !== instance) return;
        opened = false;
        socket = null;
        cancelTimer();
        const detail = event.reason === '' ? `code ${event.code}` : event.reason;
        if (!settled) {
          settled = true;
          reject(new Error(`连不上：${detail}`));
          return;
        }
        if (closedByUs) return;
        const reason: CloseReason = { code: String(event.code), detail, remote: true };
        for (const handler of closeHandlers) handler(reason);
      };

      if (openTimeoutMs > 0) {
        timer = setTimer(() => {
          // 超时：这条作废，之后它的任何回调一概忽略。
          socket = null;
          opened = false;
          instance.close();
          if (!settled) {
            settled = true;
            reject(new Error('连接超时'));
          }
        }, openTimeoutMs);
      }
    });

  return {
    open,
    close(): void {
      closedByUs = true;
      opened = false;
      const current = socket;
      // 先把它从「当前连接」上摘下来，它的 onclose 就会被忽略：主动关闭不算断线。
      socket = null;
      earlyFrames.length = 0;
      if (current !== null) current.close(1000, 'client closed');
    },
    send(frame: string): void {
      const current = socket;
      if (current === null || !opened) throw new PortError('offline', '传输没有打开');
      current.send(frame);
    },
    onFrame: (handler) => {
      frameHandlers.add(handler);
      if (!buffering) return;
      buffering = false;
      // 登记第一个处理器之后，下一次微任务才把先前攒下的帧按到达顺序交出去。
      // 不能当场交：连接管理层登记完帧处理器，接下来才在同一个同步段里开始握手并监听通知，
      // 当场交会让 hello 比监听器先到。同一个同步段里登记的处理器都会收到。
      const queued = earlyFrames.splice(0);
      queueMicrotask(() => {
        for (const frame of queued) {
          for (const registered of frameHandlers) registered(frame);
        }
      });
    },
    onClose: (handler) => {
      closeHandlers.add(handler);
    },
    isOpen: () => opened && socket !== null,
  };
}
