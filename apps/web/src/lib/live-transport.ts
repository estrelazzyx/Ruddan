import { createBackoff, createConnection, createMemoryCursorStore, createSubscriptionEngine, PortError, type HandshakeContext } from '@marina/client-runtime';
import { METHOD_META, type OutputChunk, type TerminalFrame, type RpcResult, type ServerHello, type ServerNotification, type SessionInfo, type ThreadEvent } from '@marina/contracts';
import { TransportError, type Transport, type TransportErrorCode, type TransportEvent, type TransportMethodName, type TransportParams, type TransportResult } from './transport.ts';
import { FatalHandshakeError, type AuthenticateResult } from './guest-auth.ts';
import { websocketWire, type SocketFactory } from './websocket-wire.ts';

export interface LiveTransport extends Transport {
  readonly kind: 'live';
  readonly environmentId: string | null;
  connect(): void;
  close(): void;
  dispose(): void;
}

/** 只读方法：断线期间可以等重连；其余都算写操作，断线后立即报错，不排队也不重放。 */
const READS: ReadonlySet<string> = new Set([
  'trigger.list', 'trigger.preview',
  'provider.instances', 'provider.instanceSettings',
  'provider.adapters', 'provider.discover', 'provider.paths', 'env.status', 'env.describe', 'project.list', 'project.folders',
  'workspace.files', 'workspace.preview',
  'race.list', 'race.compare',
  'issue.list', 'thread.list', 'thread.board', 'thread.get', 'thread.previewSwitch', 'thread.history', 'thread.subscribe', 'terminal.snapshot',
  'change.get', 'change.describe', 'change.previewAnnotations', 'checkpoint.list', 'git.preferences', 'git.worktrees', 'settings.get', 'diagnostics.run', 'usage.summary', 'usage.settings',
  'terminal.list', 'terminal.foreground', 'terminal.ports', 'session.list', 'onboarding.get', 'onboarding.folders',
  'activity.list', 'notification.list', 'push.status', 'inbox.list',
]);

const NO_HOST_TERMINAL = '这个服务端还没有接入宿主终端';

/**
 * 连接库的错误 → 界面认的错误。服务端的错误码原样带出（需要二次确认时 data 里是 confirmToken 与说明）；
 * 没发出去、发了但结果无法确认各留各的码，界面据此决定要不要让用户重发（FR-THR-14）。
 */
function toTransportError(error: PortError): TransportError {
  if (error.code === 'remote') return new TransportError(error.remoteCode ?? 'unknown', error.message, error.data);
  if (error.code === 'offline' || error.code === 'outcome_unknown') return new TransportError(error.code, error.message);
  if (error.code === 'disconnected') return new TransportError('offline', error.message);
  return new TransportError('unknown', error.message);
}

export interface LiveTransportOptions {
  url: string;
  socketFactory?: SocketFactory;
  /** 长期连接才启用探测，兑换配对码等一次性请求不启用。 */
  monitor?: { onTimeout?: () => void };
  dialSocket?: (signal: AbortSignal) => Promise<ReturnType<typeof websocketWire>>;
  /**
   * 远程连接的握手（FR-RMT-07）：拿到第一次 hello（还没鉴权）之后交出票据，以第二次 hello 为准。
   * 不给就是本机连接，第一次 hello 就是最终的那一次。
   */
  authenticate?: (context: HandshakeContext, first: ServerHello) => Promise<AuthenticateResult>;
}

/**
 * 连真实服务端的传输。契约形状原样进出，不做任何转换：服务端没给的字段就是没有，不从别处猜。
 * 界面侧多出来的三个终端方法在这里折成契约方法（terminal.snapshot、terminal.input、thread.resize）。
 */
export function createLiveTransport(options: LiveTransportOptions): LiveTransport {
  const listeners = new Set<(event: TransportEvent) => void>();
  const implemented = new Set<string>();
  const terminals = new Map<string, { loading: boolean; buffered: OutputChunk[]; seq: number }>();
  type UserView = { id: string; loading: boolean; seq: number; buffered: TerminalFrame[] };
  const users = new Map<string, UserView>();
  let hello: ServerHello | null = null;
  let nextHello: Promise<ServerHello> | null = null;
  let everConnected = false;
  let opening: Promise<void> | null = null;
  // 握手时服务端明确说这条凭据不能再用：不再重试，之后的调用直接报这个原因。
  let fatal: FatalHandshakeError | null = null;
  // 远程连接握手用的会话；本机连接为 null。
  let remoteSession: SessionInfo | null = null;
  const emit = (event: TransportEvent): void => { for (const listener of listeners) listener(event); };
  let dialing: AbortController | undefined;
  const connection = createConnection({
    autoConnect: false,
    ...(options.monitor && {
      backoff: createBackoff({ capMs: 8_000 }),
      handshakeTimeoutMs: 10_000,
      probe: { method: 'env.describe', idleMs: 10_000, timeoutMs: 6_000, ...options.monitor },
    }),
    dial: async () => {
      dialing = new AbortController();
      const socket = options.dialSocket ? await options.dialSocket(dialing.signal) : websocketWire(options.url, options.socketFactory ?? ((url) => new WebSocket(url)));
      nextHello = socket.hello;
      await socket.wire.open();
      return socket.wire;
    },
    handshake: async (context) => {
      try {
        const first = await nextHello!;
        if (options.authenticate) {
          const result = await options.authenticate(context, first);
          hello = result.hello;
          remoteSession = result.session;
        } else hello = first;
      } catch (error) {
        if (error instanceof FatalHandshakeError) {
          fatal = error;
          // 握手是在连接内部进行的：等它退出去再把连接关掉，不留一条会一直重试的连接。
          setTimeout(() => connection.close(), 0);
        }
        throw error;
      }
      if (hello?.protocol !== 1 || !Array.isArray(hello.implemented)) throw new Error('服务端协议不兼容');
      implemented.clear();
      for (const method of hello.implemented) implemented.add(method);
    },
  });
  const resume = () => {
    if (!fatal && connection.status !== 'closed') connection.connectNow();
  };
  const cursors = createMemoryCursorStore();
  const engine = createSubscriptionEngine({ cursors, port: connection,
    onSync: (threadId, state) => emit({ type: 'thread.sync', threadId, state }),
    onError: (error) => {
      emit({ type: 'connection.health', state: connection.status === 'connected' ? 'online' : connection.status === 'closed' ? 'offline' : 'reconnecting', detail: error instanceof Error ? error.message : String(error) });
    },
  });
  connection.onStatus((status) => {
    if (status === 'connected') everConnected = true;
    emit({ type: 'connection.health', state: status === 'connected' ? 'online' : status === 'closed' ? 'offline' : 'reconnecting', detail: connection.health().lastError });
    if (status === 'connected') {
      for (const [threadId, view] of [...users]) {
        if (view.id) void attachUser(threadId, view.id).catch(() => {});
      }
      for (const threadId of terminals.keys()) void openTerminal(threadId).catch(() => {});
    }
  });
  connection.onNotification((notification) => {
    if (notification.method === 'terminal.frame') {
      const frame = notification.params as TerminalFrame;
      const view = users.get(frame.threadId);
      if (!view || view.id !== frame.terminalId) return;
      if (view.loading) view.buffered.push(frame);
      else deliver(view, frame);
    } else if (notification.method === 'terminal.ended') {
      const end = notification.params as { threadId: string; terminalId: string; exitCode: number | null };
      if (users.get(end.threadId)?.id === end.terminalId) {
        users.delete(end.threadId);
        emit({ type: 'terminal.ended', ...end });
      }
    } else if (notification.method === 'output') {
      const chunk = notification.params as OutputChunk;
      const terminal = terminals.get(chunk.threadId);
      if (!terminal) return;
      if (terminal.loading) terminal.buffered.push(chunk);
      else if (chunk.seq > terminal.seq) {
        terminal.seq = chunk.seq;
        emit({ type: 'terminal.output', threadId: chunk.threadId, session: 'agent', dataBase64: chunk.dataBase64, foregroundPgid: null });
      }
    } else if (notification.method === 'event') {
      const event = notification.params as ServerNotification;
      // 线程事件由订阅引擎按游标交付（见 watchThread），这里不重复转发。
      if (event.type === 'inbox.changed' || event.type === 'thread.boardChanged' || event.type === 'im.changed' || event.type === 'trigger.changed') emit(event);
      else if (event.type === 'thread.changed') emit({ type: 'thread.changed', threadId: event.threadId });
      else if (event.type === 'connection.health') emit({ type: 'connection.health', state: event.state, detail: event.detail });
    }
  });

  function ready(): Promise<void> {
    if (connection.status === 'connected') return Promise.resolve();
    // 初次加载可等待连接；断线后的操作立即报错，不排队重放用户意图。
    if (fatal) return Promise.reject(new TransportError(fatal.code as TransportErrorCode, fatal.message));
    if (everConnected) return Promise.reject(new TransportError('offline', '连接已断开，操作没有发出。请等重新连接后重试。'));
    if (opening) return opening;
    const closed = (): TransportError => (fatal
      ? new TransportError(fatal.code as TransportErrorCode, fatal.message)
      : new TransportError('offline', '连接已关闭'));
    opening = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { stop(); reject(new TransportError('offline', '无法连接服务端，请确认 Ruddan 已启动。')); }, 8500);
      const stop = connection.onStatus((status) => {
        if (status === 'connected') { clearTimeout(timer); stop(); resolve(); }
        if (status === 'closed') { clearTimeout(timer); stop(); reject(closed()); }
      });
      connection.connect();
    }).finally(() => { opening = null; });
    return opening;
  }

  async function request(method: string, params: unknown): Promise<unknown> {
    await ready();
    if (!implemented.has(method)) throw new TransportError('not_implemented', `当前服务端尚未接入：${method}`);
    try {
      return await connection.call(method, params, READS.has(method) ? 'read' : 'write');
    } catch (error) {
      if (error instanceof PortError) throw toTransportError(error);
      throw new TransportError('unknown', error instanceof Error ? error.message : String(error));
    }
  }

  /** 打开智能体所在的终端：先取当前画面，再把到达的输出按序号接上（序号不大于画面的丢掉）。 */
  async function openTerminal(threadId: string): Promise<void> {
    const state = { loading: true, buffered: [] as OutputChunk[], seq: 0 };
    terminals.set(threadId, state);
    try {
      const snapshot = await request('terminal.snapshot', { threadId }) as { dataBase64: string; seq: number };
      if (terminals.get(threadId) !== state) return;
      state.seq = snapshot.seq;
      emit({ type: 'terminal.output', threadId, session: 'agent', dataBase64: snapshot.dataBase64, foregroundPgid: null, reset: true });
      for (const chunk of state.buffered) {
        if (chunk.seq <= state.seq) continue;
        state.seq = chunk.seq;
        emit({ type: 'terminal.output', threadId, session: 'agent', dataBase64: chunk.dataBase64, foregroundPgid: null });
      }
    } finally {
      state.loading = false;
      state.buffered = [];
    }
  }

  function deliver(view: UserView, frame: TerminalFrame) {
    if (frame.seq <= view.seq) return;
    view.seq = frame.seq;
    emit({ type: 'terminal.output', threadId: frame.threadId, session: 'user', dataBase64: frame.dataBase64,
      foregroundPgid: frame.foreground?.pgid ?? null });
  }

  function releaseUser(threadId: string) {
    const view = users.get(threadId);
    users.delete(threadId);
    if (view?.id && connection.status === 'connected') void request('terminal.detach', { terminalId: view.id }).catch(() => {});
  }

  async function attachUser(threadId: string, terminalId?: string) {
    await ready();
    if (!implemented.has('terminal.open')) throw new TransportError('unsupported', NO_HOST_TERMINAL);
    releaseUser(threadId);
    const view: UserView = { id: terminalId ?? '', loading: true, seq: 0, buffered: [] };
    users.set(threadId, view);
    try {
      const created = terminalId ? null : await request('terminal.open', { threadId, reuse: true }) as RpcResult<'terminal.open'>;
      if (created) view.id = created.terminal.id;
      if (users.get(threadId) === view) {
        const snap = await request('terminal.snapshot', { threadId, terminalId: view.id, watch: true }) as RpcResult<'terminal.snapshot'>;
        if (users.get(threadId) === view) {
          view.seq = snap.seq;
          emit({ type: 'terminal.output', threadId, session: 'user', dataBase64: snap.dataBase64, foregroundPgid: null, reset: true });
          for (const frame of view.buffered) deliver(view, frame);
        }
      }
      return { terminalId: view.id, cols: created?.terminal.cols ?? 120, rows: created?.terminal.rows ?? 40 };
    } catch (error) {
      if (users.get(threadId) === view && connection.status === 'connected') {
        releaseUser(threadId);
        if (view.id && error instanceof TransportError && (error.code === 'conflict' || error.code === 'not_found')) {
          emit({ type: 'terminal.ended', threadId, terminalId: view.id, exitCode: null });
        }
      }
      throw error;
    } finally { view.loading = false; view.buffered = []; }
  }

  function userId(threadId: string) {
    const view = users.get(threadId);
    if (!view || view.loading) throw new TransportError('offline', '用户终端尚未连接');
    return view.id;
  }

  async function dispatch(method: TransportMethodName, raw: unknown): Promise<unknown> {
    const params = raw as Record<string, unknown>;
    switch (method) {
      case 'terminal.open':
        if (params.session === 'user') return attachUser(params.threadId as string, params.terminalId as string | undefined);
        if (params.session !== 'agent') throw new TransportError('unsupported', NO_HOST_TERMINAL);
        await openTerminal(params.threadId as string);
        return { cols: 120, rows: 40 };
      case 'terminal.createUser':
        return request('terminal.open', params);
      case 'terminal.input':
        if (params.session === 'user') return request('terminal.write', { terminalId: userId(params.threadId as string), data: params.data });
        if (params.session !== undefined && params.session !== 'agent') throw new TransportError('unsupported', NO_HOST_TERMINAL);
        return request(method, { threadId: params.threadId, data: params.data, commandId: params.commandId });
      case 'terminal.resize':
        if (params.session === 'user') return request('terminal.resize', { terminalId: userId(params.threadId as string), cols: params.cols, rows: params.rows });
        return request('thread.resize', { threadId: params.threadId, cols: params.cols, rows: params.rows });
      default:
        return request(method, params);
    }
  }

  /** 这条连接持有的作用域够不够调这个契约方法。本机连接持有全部；远程连接看握手时用的会话。 */
  const holds = (method: keyof typeof METHOD_META): boolean => METHOD_META[method].scopes.every((scope) => hello?.scopes.includes(scope) ?? false);
  const terminalReady = (): boolean => implemented.has('terminal.snapshot') && holds('terminal.snapshot') && implemented.has('terminal.input') && holds('terminal.input');

  return {
    kind: 'live',
    get environmentId() { return hello?.environmentId ?? null; },
    get connectionState() {
      return connection.status === 'connected' ? 'online' : connection.status === 'closed' ? 'offline' : 'reconnecting';
    },
    get session(): SessionInfo | null {
      return remoteSession;
    },
    // 接没接这个方法，还要看这条连接的作用域够不够：只读的远程会话不该看到能写的入口（FR-RMT-06）。
    supports: (method) => {
      switch (method) {
        case 'terminal.createUser':
          return implemented.has('terminal.open') && holds('terminal.open');
        case 'terminal.open':
        case 'terminal.resize':
          return terminalReady();
        default:
          return implemented.has(method) && method in METHOD_META && holds(method as keyof typeof METHOD_META);
      }
    },
    supportsTerminal: (session) => session === 'agent' ? terminalReady() : !!hello?.scopes.includes('terminal:operate') &&
      hello.scopes.includes('thread:write') && hello.scopes.includes('thread:read') && implemented.has('terminal.open') && implemented.has('terminal.write'),
    connect: () => connection.connect(),
    resume,
    close: () => { dialing?.abort(); connection.close(); },
    dispose: () => { dialing?.abort(); engine.dispose(); connection.close(); listeners.clear(); terminals.clear(); users.clear(); },
    async call<M extends TransportMethodName>(method: M, params: TransportParams<M>): Promise<TransportResult<M>> {
      return await dispatch(method, params) as TransportResult<M>;
    },
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    releaseTerminal: (threadId, session) => { if (session === 'user') releaseUser(threadId); else terminals.delete(threadId); },
    resyncThread: threadId => engine.resync(threadId),
    watchThread: (threadId, afterSeq) => {
      // 首屏历史已单独加载，只追订快照之后的事件；断线重连仍由订阅引擎按已收到的游标补齐。
      if (afterSeq !== undefined) cursors.set(threadId, afterSeq);
      return engine.subscribe(threadId, (wire) => {
        emit({ type: 'thread.event', ...(wire as ThreadEvent) });
      });
    },
  };
}
