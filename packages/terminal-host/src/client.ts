import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { hostLaunch } from './host-launch.ts';
import {
  PROTOCOL_MAX,
  PROTOCOL_MIN,
  field,
  newChallenge,
  parseFrame,
  proofMatches,
  proveToken,
  readSessionInfo,
  type ClientFrame,
  type EnsureReplay,
  type ForegroundSample,
  type HostErrorCode,
  type HostSessionInfo,
  type HostSessionSpec,
  type ProtocolRange,
  type RawFrame,
} from './protocol.ts';
import { ensureHostDirectories, ensureToken, readToken, type TerminalHostPaths } from './paths.ts';

/**
 * 主进程这一侧的终端宿主客户端。它只做三件事：握手、发请求、把帧分给各个订阅。
 * 断线之后不自动重连：怎么重连、重连后哪些会话要重新接上，由用的一方决定（DP-10）。
 */

export class HostProtocolError extends Error {
  readonly code: HostErrorCode;

  constructor(code: HostErrorCode, message: string) {
    super(message);
    this.name = 'HostProtocolError';
    this.code = code;
  }
}

export interface OutputFrame {
  sessionId: string;
  seq: number;
  data: Uint8Array;
  foreground: ForegroundSample | null;
  at: number;
}

export interface HostExit {
  sessionId: string;
  exitCode: number;
  signal: number | null;
  at: number;
}

export interface StreamHandlers {
  onFrame?: (frame: OutputFrame) => void;
  onExit?: (exit: HostExit) => void;
}

export interface Attached {
  session: HostSessionInfo;
  /** 这次是新建的会话，还是接上了已有的。 */
  created: boolean;
  /** 补发下来的帧。 */
  replay: OutputFrame[];
  /** 想补的那一段已经被挤掉时，这里是被挤掉的帧数。 */
  dropped: number;
  /** 不再接收这个会话的帧。 */
  stop(): void;
}

export interface ConnectOptions {
  paths: TerminalHostPaths;
  /** 本构建支持的协议范围。 */
  protocol?: ProtocolRange;
  client?: { name: string; version: string };
  /** 连接、握手和每个请求的超时。 */
  timeoutMs?: number;
}

export interface EnsureOptions extends ConnectOptions {
  /** 拉起宿主后等它开始监听的最长时间。 */
  startupTimeoutMs?: number;
  /** 宿主进程的环境变量。省略时只带一小份无害的变量：会话的环境变量由主进程逐个给出。 */
  hostEnv?: Record<string, string>;
}

interface Stream extends StreamHandlers {
  sessionId: string;
}

interface Pending {
  resolve: (frame: RawFrame) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

type RequestFrame = Extract<ClientFrame, { id: number }>;
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
type RequestInput = DistributiveOmit<RequestFrame, 'id'>;
type SubscribeFrame = Extract<RequestFrame, { streamId: string }>;
type SubscribeInput = DistributiveOmit<SubscribeFrame, 'id' | 'streamId'>;

/** 宿主进程自己用得上的环境变量。服务进程里其余的变量一律不带给它。 */
const HOST_ENV_PASSTHROUGH = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  ...(process.platform === 'win32' ? ['SystemRoot', 'WINDIR', 'USERPROFILE', 'USERNAME', 'ComSpec'] : []),
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
] as const;

export class TerminalHostClient {
  private readonly socket: Socket;
  private readonly timeoutMs: number;
  private readonly protocolRange: ProtocolRange;
  private readonly clientInfo: { name: string; version: string };
  private readonly streams = new Map<string, Stream>();
  private readonly pending = new Map<number, Pending>();
  private readonly exitListeners = new Set<(exit: HostExit) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private nextRequestId = 1;
  private closed = false;
  private closeReason = '';
  private pendingBytes = Buffer.alloc(0);
  private negotiated: number | null = null;
  private hostInfo: { name: string; version: string; pid: number } | null = null;
  private readonly ready: Promise<void>;

  /** 握手完成后才交出一个可用的客户端。 */
  static async open(options: ConnectOptions): Promise<TerminalHostClient> {
    const token = readToken(options.paths.tokenPath);
    if (token === null) throw new Error(`找不到终端宿主的令牌文件：${options.paths.tokenPath}`);
    const client = new TerminalHostClient(options);
    try {
      await client.ready;
      const challenge = newChallenge();
      const hello = await client.request({
        t: 'hello',
        protocol: client.protocolRange,
        challenge,
        proof: proveToken(token, 'client', challenge),
        client: client.clientInfo,
      });
      if (hello.t === 'rejected') {
        const reason = field.string(hello, 'reason');
        throw new HostProtocolError(reason as HostErrorCode, describeRejection(reason));
      }
      if (hello.t !== 'welcome') throw new Error('终端宿主的应答不是 welcome');
      // 对方也要证明自己拿着同一份令牌。答不出来就不是本数据目录的宿主。
      if (!proofMatches(proveToken(token, 'host', challenge), field.string(hello, 'proof'))) {
        throw new Error(`套接字 ${options.paths.socketPath} 的另一端答不出令牌的题，不是本数据目录的终端宿主`);
      }
      client.negotiated = field.int(hello, 'protocol');
      const host = hello.host;
      client.hostInfo =
        typeof host === 'object' && host !== null
          ? {
              name: field.string(host as Record<string, unknown>, 'name'),
              version: field.string(host as Record<string, unknown>, 'version'),
              pid: field.int(host as Record<string, unknown>, 'pid'),
            }
          : null;
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  private constructor(options: ConnectOptions) {
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.protocolRange = options.protocol ?? { min: PROTOCOL_MIN, max: PROTOCOL_MAX };
    this.clientInfo = options.client ?? { name: 'marina-server', version: '0.0.0' };
    this.socket = createConnection(options.paths.socketPath);
    this.ready = new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        clearTimeout(timer);
        reject(new Error(`连不上终端宿主 ${options.paths.socketPath}：${error.message}`));
      };
      const timer = setTimeout(() => {
        this.socket.removeListener('error', onError);
        this.socket.destroy();
        reject(new Error(`连不上终端宿主 ${options.paths.socketPath}：${this.timeoutMs} 毫秒内没有连上`));
      }, this.timeoutMs);
      this.socket.once('connect', () => {
        clearTimeout(timer);
        this.socket.removeListener('error', onError);
        resolve();
      });
      this.socket.once('error', onError);
    });
    this.socket.on('data', (chunk: Buffer) => this.onData(chunk));
    this.socket.on('error', (error) => this.handleClose(`与终端宿主的连接出错：${error.message}`));
    this.socket.on('close', () => this.handleClose('与终端宿主的连接已断开'));
  }

  /** 连接还在吗。 */
  get connected(): boolean {
    return !this.closed;
  }

  /** 断开的原因。没有断开时为空串。 */
  get disconnectedReason(): string {
    return this.closeReason;
  }

  /** 握手时定下来的协议版本。 */
  get protocol(): number {
    return this.negotiated ?? PROTOCOL_MIN;
  }

  /** 宿主是谁。握手完成前为 null。 */
  get host(): { name: string; version: string; pid: number } | null {
    return this.hostInfo;
  }

  /** 某个会话结束了，不管本连接有没有订阅它都会收到（FR-TRM-07：重启后要把账对上）。 */
  onSessionExit(listener: (exit: HostExit) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  /** 连接断了。 */
  onClose(listener: (reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  async list(): Promise<HostSessionInfo[]> {
    const reply = await this.request({ t: 'list' });
    const sessions = reply.sessions;
    if (!Array.isArray(sessions)) throw new Error('终端宿主的会话清单格式不对');
    return sessions.map((item) => readSessionInfo({ session: item }, 'session'));
  }

  /** 新建会话并订阅它。已经有同名的活会话时失败。 */
  open(spec: HostSessionSpec, handlers: StreamHandlers = {}): Promise<Attached> {
    return this.subscribe({ t: 'open', spec }, handlers);
  }

  /**
   * 有同名的活会话就接上去，没有才新建。
   * 默认补发主进程还没记下的输出，给同一个进程里断了再连的订阅用；
   * 刚起来的主进程要传 'buffered'：它手里的画面是空的，得把宿主还留着的输出从头补一遍。
   */
  ensure(spec: HostSessionSpec, handlers: StreamHandlers = {}, replay: EnsureReplay = 'acked'): Promise<Attached> {
    return this.subscribe({ t: 'ensure', spec, replay }, handlers);
  }

  /** 订阅一个已有的会话，从 fromSeq 之后开始补发。 */
  attach(sessionId: string, fromSeq = 0, handlers: StreamHandlers = {}): Promise<Attached> {
    return this.subscribe({ t: 'attach', sessionId, fromSeq }, handlers);
  }

  /** 往终端里写。 resolve 表示已经交给套接字；会话本身是否还在，要看随后有没有 exit。 */
  async write(sessionId: string, data: Uint8Array | string): Promise<void> {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    await this.notify({ t: 'write', sessionId, dataBase64: Buffer.from(bytes).toString('base64') });
  }

  async resize(sessionId: string, cols: number, rows: number): Promise<void> {
    await this.notify({ t: 'resize', sessionId, cols, rows });
  }

  async kill(sessionId: string): Promise<void> {
    await this.notify({ t: 'kill', sessionId });
  }

  /** 主进程已经把截至 seq 的输出记下来了。重连时从这里之后补发。 */
  async ack(sessionId: string, seq: number): Promise<void> {
    await this.notify({ t: 'ack', sessionId, seq });
  }

  /** 现在采一次前台进程组。 */
  async foreground(sessionId: string): Promise<ForegroundSample | null> {
    const reply = await this.request({ t: 'foreground', sessionId });
    return field.sample(reply, 'foreground');
  }

  /** 卸载时只允许空闲的宿主退出。旧宿主拒绝请求时，调用方保留程序。 */
  async shutdownIfIdle(): Promise<boolean> {
    const reply = await this.request({ t: 'shutdown-if-idle' });
    return reply.t === 'idle-result' && reply.released === true;
  }

  /** 请宿主结束所有会话并退出。 */
  async shutdown(): Promise<void> {
    try {
      await this.request({ t: 'shutdown' });
    } catch (error) {
      // 宿主可能在应答送达之前就退出了。只要连接确实断了，就算它收到了。
      if (!this.closed) throw error;
    }
    this.close();
  }

  /** 主动断开。不断开宿主，会话照常运行。 */
  close(): void {
    if (this.closed) return;
    this.socket.destroy();
    this.handleClose('主进程主动断开了与终端宿主的连接');
  }

  private async subscribe(input: SubscribeInput, handlers: StreamHandlers): Promise<Attached> {
    const streamId = randomBytes(8).toString('hex');
    const stream: Stream = { sessionId: input.t === 'attach' ? input.sessionId : input.spec.id, ...handlers };
    this.streams.set(streamId, stream);
    try {
      const reply = await this.request({ ...input, streamId } as DistributiveOmit<SubscribeFrame, 'id'>);
      const attached = readAttached(reply);
      stream.sessionId = attached.session.id;
      return {
        ...attached,
        stop: () => {
          this.streams.delete(streamId);
          void this.notify({ t: 'detach', streamId }).catch(() => {});
        },
      };
    } catch (error) {
      this.streams.delete(streamId);
      throw error;
    }
  }

  private request(input: RequestInput): Promise<RawFrame> {
    return new Promise<RawFrame>((resolve, reject) => {
      if (this.closed) {
        reject(new Error(this.closeReason || '与终端宿主的连接已经断开'));
        return;
      }
      const id = this.nextRequestId;
      this.nextRequestId += 1;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`终端宿主在 ${this.timeoutMs} 毫秒内没有回应请求“${input.t}”`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(encode({ ...input, id }), (error) => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new Error(`请求没有发出去：${error.message}`));
        }
      });
    });
  }

  private notify(frame: ClientFrame): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.closed) {
        reject(new Error(this.closeReason || '与终端宿主的连接已经断开'));
        return;
      }
      this.socket.write(encode(frame), (error) => {
        if (error) reject(new Error(`没有发出去：${error.message}`));
        else resolve();
      });
    });
  }

  private onData(chunk: Buffer): void {
    this.pendingBytes = Buffer.concat([this.pendingBytes, chunk]);
    let index = this.pendingBytes.indexOf(0x0a);
    while (index !== -1) {
      const line = this.pendingBytes.subarray(0, index).toString('utf8');
      this.pendingBytes = this.pendingBytes.subarray(index + 1);
      index = this.pendingBytes.indexOf(0x0a);
      const frame = parseFrame(line);
      // 宿主发来的东西内容不对时不冒险继续：断开，让用的一方按“状态未知”处理。
      if (frame === null) {
        this.socket.destroy();
        this.handleClose('终端宿主发来了一帧无法解析的内容');
        return;
      }
      try {
        this.handle(frame);
      } catch {
        this.socket.destroy();
        this.handleClose('终端宿主发来了一帧内容不对的帧');
        return;
      }
    }
  }

  private handle(frame: RawFrame): void {
    if (frame.t === 'frame') {
      const stream = this.streams.get(field.string(frame, 'streamId'));
      if (stream !== undefined) stream.onFrame?.(readFrame(frame, field.string(frame, 'sessionId')));
      return;
    }
    if (frame.t === 'exit') {
      const exit = readExit(frame);
      for (const stream of this.streams.values()) {
        if (stream.sessionId === exit.sessionId) stream.onExit?.(exit);
      }
      for (const listener of this.exitListeners) listener(exit);
      return;
    }
    if (frame.id === null) return;
    const pending = this.pending.get(frame.id);
    if (pending === undefined) return;
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.t === 'error') pending.reject(new HostProtocolError(codeOf(frame), field.string(frame, 'message')));
    else pending.resolve(frame);
  }

  private handleClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pending.clear();
    for (const listener of this.closeListeners) listener(reason);
  }
}

/** 连接一个已经在运行的终端宿主。连不上、令牌不对都直接失败。 */
export function connectTerminalHost(options: ConnectOptions): Promise<TerminalHostClient> {
  return TerminalHostClient.open(options);
}

/**
 * 确保有一个终端宿主可用：连得上就用现成的，连不上就拉起一个再连。
 * 宿主是脱离主进程的独立进程，主进程退出后它和它名下的终端继续运行（FR-TRM-07）。
 */
export async function ensureTerminalHost(options: EnsureOptions): Promise<TerminalHostClient> {
  const existing = await tryConnect(options);
  if (existing.client !== null) return existing.client;
  const { paths } = options;
  try {
    ensureHostDirectories(paths);
    ensureToken(paths.tokenPath);
  } catch (error) {
    throw new Error(`没法为终端宿主准备目录：${error instanceof Error ? error.message : String(error)}`);
  }
  spawnHost(options);
  const budget = options.startupTimeoutMs ?? 5000;
  const deadline = Date.now() + budget;
  let lastError: Error = existing.error;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const attempt = await tryConnect(options);
    if (attempt.client !== null) return attempt.client;
    lastError = attempt.error;
    // 已经有宿主、只是令牌对不上：再等也不会好。
    if (isProofFailure(lastError)) throw lastError;
  }
  throw new Error(`终端宿主没有在 ${budget} 毫秒内启动。${readLogTail(paths.logPath) ?? describe(lastError)}`);
}

interface ConnectAttempt {
  client: TerminalHostClient | null;
  error: Error;
}

async function tryConnect(options: ConnectOptions): Promise<ConnectAttempt> {
  try {
    return {
      client: await connectTerminalHost({ ...options, timeoutMs: Math.min(options.timeoutMs ?? 1000, 1000) }),
      error: new Error('没有错误'),
    };
  } catch (error) {
    return { client: null, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

function spawnHost(options: EnsureOptions): void {
  const { paths } = options;
  const entry = fileURLToPath(new URL('./host-main.ts', import.meta.url));
  const logFd = openSync(paths.logPath, 'a', 0o600);
  try {
    const launch = hostLaunch(
      process.execPath,
      [
        entry,
        '--socket',
        paths.socketPath,
        '--token-file',
        paths.tokenPath,
        '--pid-file',
        paths.pidPath,
        '--log',
        paths.logPath,
        '--version',
        options.client?.version ?? '0.0.0',
      ],
      hostEnvironment(options.hostEnv),
    );
    const child = spawn(launch.file, launch.args, {
      detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd], env: launch.env,
    });
    child.unref();
    // 拉不起来时，随后的轮询超时会把原因报出来。
    child.on('error', () => {});
  } finally {
    closeSync(logFd);
  }
}

/** 令牌对不上有两种表现：对方答不出我们的题，或者对方先拒了我们的答卷。 */
function isProofFailure(error: Error): boolean {
  return (error instanceof HostProtocolError && error.code === 'bad-proof') || error.message.includes('答不出令牌的题');
}

function hostEnvironment(extra: Record<string, string> | undefined): Record<string, string> {
  if (extra !== undefined) return extra;
  const env: Record<string, string> = {};
  for (const name of HOST_ENV_PASSTHROUGH) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function readLogTail(path: string): string | null {
  try {
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n').slice(-3);
    return lines.length > 0 && lines[0] !== '' ? `宿主日志末尾：${lines.map((line) => line.slice(0, 200)).join(' / ')}` : null;
  } catch {
    return null;
  }
}

function describe(error: Error): string {
  return `最后一次的错误：${error.message}`;
}

function describeRejection(reason: string): string {
  return reason === 'bad-proof' ? '终端宿主拒绝了令牌' : '终端宿主的协议版本与本构建没有交集';
}

function codeOf(frame: RawFrame): HostErrorCode {
  const code = frame.code;
  return typeof code === 'string' ? (code as HostErrorCode) : 'bad-frame';
}

function encode(frame: ClientFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

function readFrame(frame: Record<string, unknown>, sessionId: string): OutputFrame {
  return {
    sessionId,
    seq: field.int(frame, 'seq'),
    data: Buffer.from(field.string(frame, 'dataBase64'), 'base64'),
    foreground: field.sample(frame, 'foreground'),
    at: field.int(frame, 'at'),
  };
}

function readExit(frame: RawFrame): HostExit {
  const signal = frame.signal;
  return {
    sessionId: field.string(frame, 'sessionId'),
    exitCode: field.anyInt(frame, 'exitCode'),
    signal: typeof signal === 'number' || signal === null ? signal : null,
    at: field.int(frame, 'at'),
  };
}

function readAttached(reply: RawFrame): Omit<Attached, 'stop'> {
  const session = readSessionInfo(reply, 'session');
  const replay = reply.replay;
  if (!Array.isArray(replay)) throw new Error('终端宿主的 attached 应答缺少补发清单');
  return {
    session,
    created: reply.created === true,
    replay: (replay as Record<string, unknown>[]).map((item) => readFrame(item, session.id)),
    dropped: field.int(reply, 'dropped'),
  };
}
