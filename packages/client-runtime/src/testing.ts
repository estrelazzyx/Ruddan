import type { RpcConnection } from './connection.ts';
import {
  PortError,
  type PortNotification,
  type PortStatus,
  type RpcPort,
  type ThreadEventLike,
  type TransportHealth,
} from './types.ts';

type Responder = (method: string, params: Record<string, unknown>) => unknown;

/** 可脚本化的假 RpcPort：测试里指定每个方法的返回值、推送通知、模拟断开与重连。 */
export interface ScriptedPort {
  readonly port: RpcPort;
  /** 调用记录，每条是「方法:threadId:fromSeq」。 */
  readonly calls: string[];
  respond(next: Responder): void;
  /** 推送一条通知。默认按线程事件的方法名。 */
  push(params: unknown, method?: string): void;
  setStatus(next: PortStatus): void;
}

export function createScriptedPort(initial: Responder = () => ({})): ScriptedPort {
  let status: PortStatus = 'connected';
  let responder = initial;
  const statusHandlers = new Set<(next: PortStatus) => void>();
  const eventHandlers = new Set<(notification: PortNotification) => void>();
  const calls: string[] = [];

  return {
    calls,
    port: {
      call(method, params) {
        const p = (params ?? {}) as Record<string, unknown>;
        calls.push(`${method}:${String(p['threadId'])}:${String(p['fromSeq'])}`);
        if (status !== 'connected') return Promise.reject(new PortError('offline', '没有连接'));
        try {
          return Promise.resolve(responder(method, p));
        } catch (error) {
          return Promise.reject(error);
        }
      },
      onEvent(handler) {
        eventHandlers.add(handler);
        return () => {
          eventHandlers.delete(handler);
        };
      },
      onStatus(handler) {
        statusHandlers.add(handler);
        return () => {
          statusHandlers.delete(handler);
        };
      },
    },
    respond(next) {
      responder = next;
    },
    push(params, method = 'event') {
      const notification: PortNotification = { method, params };
      for (const handler of eventHandlers) handler(notification);
    },
    setStatus(next) {
      status = next;
      for (const handler of statusHandlers) handler(next);
    },
  };
}

/** 造一条线程事件。 */
export function threadEvent(threadId: string, seq: number, type = 'text.delta'): ThreadEventLike {
  return { threadId, seq, at: 1000 + seq, payload: { type, text: `#${seq}` } };
}

/** 从 from 到 to 的连续整数，含两端。 */
export function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, index) => from + index);
}

/** 让微任务跑完。 */
export async function settle(): Promise<void> {
  for (let round = 0; round < 50; round += 1) await Promise.resolve();
}

/**
 * 一个带历史的假服务端：thread.subscribe 从 fromSeq 开始返回一页事件，页大小固定。
 * 把它的 respond 交给 ScriptedPort.respond 即可。
 */
export function createHistoryServer(pageSize: number): {
  add(threadId: string, count: number, type?: string): void;
  respond: Responder;
} {
  const history = new Map<string, ThreadEventLike[]>();
  return {
    add(threadId, count, type) {
      const list = history.get(threadId) ?? [];
      const start = list.length;
      for (let i = 1; i <= count; i += 1) list.push(threadEvent(threadId, start + i, type));
      history.set(threadId, list);
    },
    respond(method, params) {
      if (method !== 'thread.subscribe') return {};
      const threadId = String(params['threadId']);
      const from = Number(params['fromSeq'] ?? 1);
      const remaining = (history.get(threadId) ?? []).filter((event) => event.seq >= from);
      return { events: remaining.slice(0, pageSize), hasMore: remaining.length > pageSize };
    },
  };
}

/** 把一个 RpcPort 包成 RpcConnection，健康信号固定为「已连接」。给多环境运行时的测试用。 */
export function asConnection(port: RpcPort, health: Partial<TransportHealth> = {}): RpcConnection {
  const fixed: TransportHealth = {
    state: 'connected',
    failures: 0,
    lastConnectedAt: 1,
    lastFrameAt: 1,
    lastError: null,
    nextRetryAt: null,
    ...health,
  };
  let closed = false;
  return {
    get status(): PortStatus {
      return closed ? 'closed' : 'connected';
    },
    call: (method, params, kind) => port.call(method, params, kind),
    onNotification: (handler) => port.onEvent(handler),
    onEvent: (handler) => port.onEvent(handler),
    onStatus: (handler) => port.onStatus(handler),
    onHealth: () => () => {},
    health: () => fixed,
    connect: () => {},
    connectNow: () => {},
    close: () => {
      closed = true;
    },
  };
}
