import type { DeviceRoute } from './browser-routes.ts';
/**
 * Web 界面与服务端之间的传输抽象（DP-2、FR-RMT）。
 *
 * 方法名、参数与结果直接用 `@marina/contracts` 的契约 v1：页面、演示打桩、真实传输说的是同一种形状，
 * 所以演示模式下走通的东西，换成真实服务端也成立。本文件只留传输接口、连接级事件、错误与内存打桩。
 *
 * 本文件不依赖 React 和 DOM，可以直接用 `node --test` 跑测试。相对路径 import 一律带扩展名。
 */
import type { Accepted, InboxChange, RpcErrorCode, RpcMethods, SessionInfo, ThreadEvent } from '@marina/contracts';

// 契约里的数据类型从这里原样转出去，页面只需要 import 这一个文件。
export type * from '@marina/contracts';

/** agent：智能体所在的终端；user：用户自己打开的宿主终端。两者分开保存（FR-TRM-03）。 */
export type TerminalSession = 'agent' | 'user';

/**
 * 界面可以调用的方法：契约的方法表，外加三个终端方法。
 * 这里按线程和会话类型操作，区别于契约里按 terminalId 操作的宿主终端。
 * - terminal.open：开始接收一个会话的输出，并补发当前画面；
 * - terminal.resize：改终端尺寸（真实传输把它折成 thread.resize）；
 * - terminal.input 多一个 session，指明是往智能体的终端还是宿主终端里写（不给就是智能体的终端）。
 */
export interface TransportMethods extends Omit<RpcMethods, 'terminal.input' | 'terminal.open' | 'terminal.resize'> {
  'terminal.createUser': RpcMethods['terminal.open'];
  'terminal.open': { params: { threadId: string; session: TerminalSession; terminalId?: string }; result: { cols: number; rows: number; terminalId?: string } };
  'terminal.input': { params: { threadId: string; data: string; session?: TerminalSession; commandId?: string }; result: Accepted };
  'terminal.resize': { params: { threadId: string; cols: number; rows: number; session?: TerminalSession }; result: Accepted };
}

export type TransportMethodName = keyof TransportMethods;
export type TransportParams<M extends TransportMethodName> = TransportMethods[M]['params'];
export type TransportResult<M extends TransportMethodName> = TransportMethods[M]['result'];

// ---------- 事件 ----------

export type ConnectionState = 'online' | 'offline' | 'reconnecting';

export type ThreadSync = 'offline' | 'syncing' | 'live' | 'failed';
export type TransportEvent =
  | { type: 'thread.sync'; threadId: string; state: ThreadSync }
  | { type: 'connection.health'; state: ConnectionState; detail: string | null }
  /** 线程事件流里的一条，字段与契约的 ThreadEvent 相同，外加 type 便于判别。 */
  | ({ type: 'thread.event' } & ThreadEvent)
  /** 收件箱有变化。它是全局通知，不属于哪一个线程的事件流。 */
  | ({ type: 'inbox.changed' } & InboxChange)
  /** 线程的摘要有变化（状态、待办数、归档等），收到后重新取这个线程的摘要或列表。 */
  | { type: 'thread.changed'; threadId: string }
  | { type: 'thread.boardChanged' }
  | { type: 'im.changed' }
  | { type: 'trigger.changed' }
  /**
   * 原始终端输出走独立通道，不进线程的事件流，也不占序号（FR-THR-06、FR-TRM-06）。
   * dataBase64 是这一帧的字节（base64），可能切在多字节字符中间，由终端自己拼。
   * foregroundPgid 是前台进程组，用来判断现在前台是 shell 还是智能体；拿不到时为 null。
   * reset 为 true 表示先清屏再写（重新打开终端时补发的当前画面）。
   */
  | { type: 'terminal.ended'; threadId: string; terminalId: string; exitCode: number | null }
  | {
      type: 'terminal.output';
      threadId: string;
      session: TerminalSession;
      dataBase64: string;
      foregroundPgid: number | null;
      reset?: boolean;
    };

// ---------- 错误 ----------

/** 契约的错误码，加上传输自己会出的两种：offline 连接断了；outcome_unknown 发没发出去无法确认。 */
export type TransportErrorCode = RpcErrorCode | 'offline' | 'outcome_unknown';

/** 需要用户二次确认时服务端附带的说明与凭据（改默认运行模式、开启网络访问，FR-PRM-02、FR-ENV-05）。 */
export interface ConfirmationRequired {
  confirmToken: string;
  summary: string;
}

export class TransportError extends Error {
  readonly code: TransportErrorCode;
  /** 服务端附加的信息；需要二次确认时是 ConfirmationRequired。永不包含令牌与密钥。 */
  readonly data: unknown;

  constructor(code: TransportErrorCode, message: string, data?: unknown) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
    this.data = data;
  }
}

// ---------- 传输接口 ----------

export interface Transport {
  /** live 连的是真实服务端；demo 用内存打桩。只用来显示“演示数据”和调整布局，不要用它判断某项功能有没有。 */
  readonly kind?: 'live' | 'demo';
  /** 这个服务端接没接某个方法。界面据此决定一项功能可用还是不显示，不去猜。 */
  supports(method: TransportMethodName): boolean;
  /** 能不能打开某个终端会话（FR-TRM-01、03）。 */
  supportsTerminal(session: TerminalSession): boolean;
  /**
   * 远程连接握手用的会话（FR-RMT-07）：访客会话只能看被分享的那一个线程。
   * 本机连接与演示打桩没有这一项（undefined）。
   */
  readonly session?: SessionInfo | null;
  readonly connectionState?: ConnectionState;
  readonly deviceRoutes?: {
    primary: string;
    current(): string;
    list(): Promise<DeviceRoute[]>;
    save(routes: DeviceRoute[]): Promise<boolean>;
  };
  /** 开始接收一个线程的实时事件。 */
  resyncThread?(threadId: string): void;
  watchThread?(threadId: string, afterSeq?: number): () => void;
  /** 离开线程页，之后不再需要它的终端输出。 */
  releaseTerminal?(threadId: string, session?: TerminalSession): void;
  connect?(): void;
  resume?(): void;
  close?(): void;
  call<M extends TransportMethodName>(method: M, params: TransportParams<M>): Promise<TransportResult<M>>;
  subscribe(listener: (event: TransportEvent) => void): () => void;
}

// ---------- 内存打桩 ----------

// 只取类型，运行时不会形成循环依赖（world.ts 对本文件也只有 import type）。
import type { StubWorld } from './stub/world.ts';

/** 打桩共享状态的定义在 stub/world.ts；这里转出来，使用方只需 import transport.ts。 */
export type { StubWorld };
export type { StubInboxRecord, StubResolution } from './stub/world.ts';

/** 由线程历史中的 inbox.resolved 事件恢复的答复。 */
export interface InboxResolution {
  decidedBy: string;
  decidedAt: number;
  optionId?: string;
  text?: string;
}

export type StubContext = {
  /** 打桩向订阅方推送一条事件。 */
  push(event: TransportEvent): void;
  world: StubWorld;
  now(): number;
};

export type StubMethod<M extends TransportMethodName> = (
  params: TransportParams<M>,
  ctx: StubContext,
) => TransportResult<M> | Promise<TransportResult<M>>;

/** 每个功能提供一部分方法，组合起来就是一个完整的打桩。 */
export type StubMethods = { [M in TransportMethodName]?: StubMethod<M> };

export function composeStubs(...parts: Partial<StubMethods>[]): Partial<StubMethods> {
  return Object.assign({}, ...parts);
}

export function createMemoryTransport(stubs: Partial<StubMethods>, world: StubWorld): Transport {
  const listeners = new Set<(event: TransportEvent) => void>();
  const emit = (event: TransportEvent): void => {
    for (const listener of listeners) listener(event);
  };
  const ctx: StubContext = { push: emit, world, now: () => Date.now() };
  const supports = (method: TransportMethodName): boolean => stubs[method] !== undefined;

  return {
    kind: 'demo',
    supports,
    // 演示模式下两个会话由同一个终端打桩提供；提供方有没有原始终端由页面按能力声明判断。
    supportsTerminal: () => supports('terminal.open'),
    async call(method, params) {
      const handler = stubs[method] as StubMethod<typeof method> | undefined;
      if (!handler) {
        throw new TransportError('not_implemented', `打桩尚未实现：${String(method)}`);
      }
      return handler(params, ctx);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
