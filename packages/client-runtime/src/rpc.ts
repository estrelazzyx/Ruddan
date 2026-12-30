import { defaultClearTimer, defaultSetTimer } from './timers.ts';
import { PortError, type CallKind, type PortNotification, type TimerClearer, type TimerSetter } from './types.ts';
import type { WireTransport } from './transport.ts';

export interface RpcClientOptions {
  /** 已经打开的传输。 */
  transport: WireTransport;
  /** 等待响应的上限；0 表示不设。默认 30 秒。 */
  timeoutMs?: number;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: PortError): void;
  kind: CallKind;
  timer: unknown;
}

/** 一条连接上的 JSON-RPC 客户端。请求与响应按 id 关联；不做任何重发。 */
export interface RpcClient {
  request(method: string, params?: unknown, kind?: CallKind): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  onNotification(handler: (notification: PortNotification) => void): () => void;
  /** 处理收到的文本帧。不是 JSON、不是对象的帧直接忽略。 */
  handleFrame(frame: string): void;
  /** 传输断开时调用：未完成的请求全部以明确的错误结束。 */
  settle(): void;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export function createRpcClient(options: RpcClientOptions): RpcClient {
  const { transport } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const pending = new Map<number, Pending>();
  const notificationHandlers = new Set<(notification: PortNotification) => void>();
  let nextId = 1;

  function finish(id: number, error?: PortError, result?: unknown): void {
    const entry = pending.get(id);
    if (entry === undefined) return;
    pending.delete(id);
    if (entry.timer !== undefined) clearTimer(entry.timer);
    if (error !== undefined) entry.reject(error);
    else entry.resolve(result);
  }

  function handleFrame(frame: string): void {
    let message: unknown;
    try {
      message = JSON.parse(frame);
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const { id, result, error, method, params } = message as {
      id?: unknown;
      result?: unknown;
      error?: unknown;
      method?: unknown;
      params?: unknown;
    };
    if (typeof id === 'number' && ('result' in (message as object) || 'error' in (message as object))) {
      if (error === undefined) finish(id, undefined, result);
      else {
        const detail = error as { code?: unknown; message?: unknown; data?: unknown };
        finish(
          id,
          new PortError(
            'remote',
            typeof detail.message === 'string' ? detail.message : '服务端返回了错误',
            typeof detail.code === 'string' ? detail.code : 'unknown',
            detail.data,
          ),
        );
      }
      return;
    }
    if (typeof method === 'string') {
      const notification: PortNotification = { method, params };
      for (const handler of notificationHandlers) handler(notification);
    }
  }

  return {
    request(method, params, kind = 'read') {
      if (!transport.isOpen()) {
        return Promise.reject(
          new PortError('offline', kind === 'write' ? '没有连接，这次写操作没有发出去' : '没有连接'),
        );
      }
      const id = nextId;
      nextId += 1;
      try {
        transport.send(JSON.stringify({ id, method, params: params ?? {} }));
      } catch {
        return Promise.reject(new PortError('offline', '没有连接，调用没有发出去'));
      }
      return new Promise<unknown>((resolve, reject) => {
        const entry: Pending = { resolve, reject, kind, timer: undefined };
        // 先登记再计时：定时器回调有可能在登记之前就被假时钟触发。
        pending.set(id, entry);
        // 人工确认过的发布可能包含凭据读取、pre-push 钩子、Git 传输和托管平台请求。
        const limit = options.timeoutMs === undefined && (method === 'issue.search' || method === 'change.guide' || method === 'git.push' || method === 'git.createPr' || method === 'git.previewSquash' || method === 'git.mergePr' || method === 'git.autoMerge' || method === 'git.prApply' || method === 'git.prRead' || method === 'git.refreshPr') ? 180000 : timeoutMs;
        if (limit > 0) {
          entry.timer = setTimer(() => finish(id, new PortError('timeout', `等待 ${method} 的响应超时`)), limit);
        }
      });
    },

    notify(method, params) {
      if (transport.isOpen()) transport.send(JSON.stringify({ method, params: params ?? {} }));
    },

    onNotification(handler) {
      notificationHandlers.add(handler);
      return () => {
        notificationHandlers.delete(handler);
      };
    },

    handleFrame,

    settle() {
      for (const [id, entry] of [...pending]) {
        finish(
          id,
          entry.kind === 'write'
            ? new PortError('outcome_unknown', '连接在收到结果之前断开，这次写操作的结果未知；不会自动重发')
            : new PortError('disconnected', '连接在收到结果之前断开'),
        );
      }
    },
  };
}
