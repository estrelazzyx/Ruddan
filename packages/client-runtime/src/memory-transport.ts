import { PortError, type TimerSetter } from './types.ts';
import type { CloseReason, WireTransport } from './transport.ts';

/** 第一个处理器登记之前最多攒多少帧，与 ws-transport.ts 一致。 */
const MAX_EARLY_FRAMES = 64;

export interface MemoryLinkOptions {
  /** 每一帧的投递延迟。给了 setTimer 就用它投递，否则 0 表示用微任务尽快投递。 */
  delayMs?: number;
  /** 返回 true 表示这一帧在路上丢了。 */
  drop?: (frame: string, direction: 'toServer' | 'toClient') => boolean;
  setTimer?: TimerSetter;
}

export interface MemoryLink {
  /** 客户端那一侧，交给 createConnection 的 dial。 */
  client: WireTransport;
  /** 服务端那一侧，测试里的假服务端用它收发。 */
  server: WireTransport;
  /** 断开链路，两侧都会收到关闭。which 表示是哪一侧断的。 */
  disconnect(which: 'client' | 'server'): void;
  isConnected(): boolean;
}

interface LinkState {
  connected: boolean;
}

type Role = 'client' | 'server';

class MemorySide implements WireTransport {
  private readonly state: LinkState;
  private readonly role: Role;
  private readonly emit: (frame: string, from: Role) => void;
  private peer: MemorySide | null = null;
  private opened = false;
  private readonly frameHandlers = new Set<(frame: string) => void>();
  private readonly closeHandlers = new Set<(reason: CloseReason) => void>();
  // 和真实传输一样：第一个处理器登记之前到达的帧先攒着，不丢。
  private readonly earlyFrames: string[] = [];
  private buffering = true;

  constructor(state: LinkState, role: Role, emit: (frame: string, from: Role) => void) {
    this.state = state;
    this.role = role;
    this.emit = emit;
  }

  attach(peer: MemorySide): void {
    this.peer = peer;
  }

  async open(): Promise<void> {
    this.opened = true;
  }

  close(): void {
    this.teardown({ code: 'closed', detail: `${this.role} 主动关闭`, remote: false }, this.role);
  }

  send(frame: string): void {
    if (!this.isOpen()) throw new PortError('offline', '传输没有打开');
    this.emit(frame, this.role);
  }

  onFrame(handler: (frame: string) => void): void {
    this.frameHandlers.add(handler);
    if (!this.buffering) return;
    this.buffering = false;
    // 与 ws-transport.ts 一致：下一次微任务才交，让同一个同步段里登记的处理器都收到。
    const queued = this.earlyFrames.splice(0);
    queueMicrotask(() => {
      for (const frame of queued) {
        for (const registered of this.frameHandlers) registered(frame);
      }
    });
  }

  onClose(handler: (reason: CloseReason) => void): void {
    this.closeHandlers.add(handler);
  }

  isOpen(): boolean {
    return this.opened && this.state.connected;
  }

  /** 对端投递过来的一帧。 */
  receive(frame: string): void {
    if (!this.isOpen()) return;
    if (this.buffering) {
      if (this.earlyFrames.length < MAX_EARLY_FRAMES) this.earlyFrames.push(frame);
      return;
    }
    for (const handler of this.frameHandlers) handler(frame);
  }

  teardown(reason: CloseReason, origin: Role): void {
    if (!this.state.connected) return;
    this.state.connected = false;
    const sides: MemorySide[] = this.peer === null ? [this] : [this, this.peer];
    for (const side of sides) {
      for (const handler of side.closeHandlers) handler({ ...reason, remote: side.role !== origin });
    }
  }
}

/** 建一条内存链路。两侧都是 WireTransport，双向连通；可以延迟、丢帧、随时断开。 */
export function createMemoryLink(options: MemoryLinkOptions = {}): MemoryLink {
  const state: LinkState = { connected: true };
  const drop = options.drop;
  const delayMs = options.delayMs ?? 0;

  const emit = (frame: string, from: Role): void => {
    if (!state.connected) return;
    if (drop !== undefined && drop(frame, from === 'client' ? 'toServer' : 'toClient')) return;
    const direction: Role = from === 'client' ? 'server' : 'client';
    const target = direction === 'server' ? server : client;
    const deliver = (): void => target.receive(frame);
    if (delayMs > 0 && options.setTimer !== undefined) options.setTimer(deliver, delayMs);
    else queueMicrotask(deliver);
  };

  const client = new MemorySide(state, 'client', emit);
  const server = new MemorySide(state, 'server', emit);
  client.attach(server);
  server.attach(client);

  return {
    client,
    server,
    disconnect: (which) => {
      const side = which === 'client' ? client : server;
      side.teardown({ code: 'disconnect', detail: `${which} 断开了链路`, remote: true }, which);
    },
    isConnected: () => state.connected,
  };
}

export interface RpcRequestRecord {
  id: number;
  method: string;
  params: unknown;
}

/** 内存链路上的假服务端：收请求、按处理函数应答、随时推送通知。测试与 Web 打桩都用它。 */
export interface MemoryRpcServer {
  requests: RpcRequestRecord[];
  onRequest(handler: (method: string, params: unknown) => unknown | Promise<unknown>): void;
  notify(method: string, params: unknown): void;
}

export function createMemoryRpcServer(transport: WireTransport): MemoryRpcServer {
  let handler: ((method: string, params: unknown) => unknown | Promise<unknown>) | null = null;
  const requests: RpcRequestRecord[] = [];
  const respond = (response: unknown): void => {
    if (transport.isOpen()) transport.send(JSON.stringify(response));
  };

  void transport.open();
  transport.onFrame((frame) => {
    let message: unknown;
    try {
      message = JSON.parse(frame);
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof id !== 'number' || typeof method !== 'string') return;
    requests.push({ id, method, params });
    const current = handler;
    if (current === null) {
      respond({ id, error: { code: 'method_not_found', message: `假服务端没有处理：${method}` } });
      return;
    }
    Promise.resolve()
      .then(() => current(method, params))
      .then(
        (result) => respond({ id, result }),
      (error: unknown) => {
        const cause = error as { code?: unknown; data?: unknown };
        // 错误码原样带回，让客户端看到服务端给的码（例如 not_found）；附加信息也原样带回。
        const code = typeof cause.code === 'string' ? cause.code : 'internal';
        respond({
          id,
          error: {
            code,
            message: error instanceof Error ? error.message : String(error),
            ...(cause.data === undefined ? {} : { data: cause.data }),
          },
        });
      },
      );
  });

  return {
    requests,
    onRequest: (next) => {
      handler = next;
    },
    notify: (method, params) => {
      if (transport.isOpen()) transport.send(JSON.stringify({ method, params }));
    },
  };
}
