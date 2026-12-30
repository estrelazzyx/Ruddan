import type {
  ForegroundSample,
  HostErrorCode,
  HostFrame,
  HostFrameRecord,
  HostSessionInfo,
  HostSessionSpec,
  ProtocolRange,
  RawFrame,
  TerminalSessionKind,
} from './protocol.ts';
import {
  FrameError,
  HOST_NAME,
  PROTOCOL_MAX,
  PROTOCOL_MIN,
  field,
  negotiateProtocol,
  parseFrame,
  proofMatches,
  proveToken,
} from './protocol.ts';
import type { PtyBackend, PtyExit, PtyHandle } from './pty-backend.ts';
import type { ForegroundSampler } from './foreground.ts';

/**
 * 终端宿主：所有伪终端的归属者。它和主进程是两个进程，主进程升级或崩溃时这里的终端照常运行（FR-TRM-07）。
 * 这一层不碰套接字：连接的收发由 HostConnection 提供，所以测试里可以直接把帧递进来。
 */

/** 一条连接的发送端。宿主只往这里写帧，不关心底下是套接字还是别的东西。 */
export interface HostConnection {
  send(frame: HostFrame): void;
  close(): void;
}

/** 一条连上来的主进程连接。握手通过之前，它除了 hello 什么也做不了。 */
export interface HostLink {
  /** 订阅号到会话 id。一个连接可以用不同的订阅号同时收多个会话的帧。 */
  readonly streams: Map<string, string>;
  handshaken: boolean;
  ended: boolean;
  send(frame: HostFrame): void;
  receive(line: string): void;
  /** 连接断了。它名下的订阅全部作废。 */
  end(): void;
}

interface Session {
  id: string;
  kind: TerminalSessionKind;
  threadId: string;
  pid: number | null;
  cwd: string;
  command: string[];
  cols: number;
  rows: number;
  createdAt: number;
  /** 下一帧的序号。同一个 id 换了新进程也接着数，游标不会指到两帧上去。 */
  nextSeq: number;
  lastSeq: number;
  /** 主进程确认已经记下的最后一帧。重连时从这里之后补发。 */
  ackedSeq: number;
  /** 留在内存里、可以补发的帧。 */
  ring: HostFrameRecord[];
  ringChars: number;
  maxRingChars: number;
  alive: boolean;
  exit: { exitCode: number; signal: number | null; at: number } | null;
  handle: PtyHandle | null;
  buffer: OutputBuffer;
  /** 哪些连接的哪些订阅在收这个会话的帧。 */
  listeners: Map<HostLink, Set<string>>;
}

const SESSION_ID = /^[A-Za-z0-9:_-]{1,128}$/;
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;
const MAX_DIMENSION = 10000;

export interface TerminalHostOptions {
  backend: PtyBackend;
  sampler: ForegroundSampler;
  /** 和主进程共用的令牌。只用来对答挑战，不外发。 */
  token: string;
  version?: string;
  now?: () => number;
  /** 每个会话留在内存里可供补发的输出量（base64 字符数），按会话种类分。 */
  bufferChars?: Partial<Record<TerminalSessionKind, number>>;
  /** 已结束会话的保留时长与最多个数，供重启后的主进程对账。 */
  exitTtlMs?: number;
  maxExitRecords?: number;
  /** 输出合并窗口。终端程序会连着吐很多小块，攒一小段时间再发一帧。 */
  frameWindowMs?: number;
  maxFrameBytes?: number;
  /** 主进程请求关闭宿主。宿主进程收到后结束所有会话并退出。 */
  onShutdown?: () => void;
}

export class TerminalHost {
  private readonly backend: PtyBackend;
  private readonly sampler: ForegroundSampler;
  private readonly token: string;
  private readonly version: string;
  private readonly now: () => number;
  private readonly bufferChars: Record<TerminalSessionKind, number>;
  private readonly exitTtlMs: number;
  private readonly maxExitRecords: number;
  private readonly frameWindowMs: number;
  private readonly maxFrameBytes: number;
  private readonly onShutdown: (() => void) | undefined;
  private readonly sessions = new Map<string, Session>();
  /** 已结束会话的 id，按结束的先后排。 */
  private exits: string[] = [];
  private readonly links = new Set<HostLink>();

  constructor(options: TerminalHostOptions) {
    this.backend = options.backend;
    this.sampler = options.sampler;
    this.token = options.token;
    this.version = options.version ?? '0.0.0';
    this.now = options.now ?? Date.now;
    this.bufferChars = { agent: 1024 * 1024, user: 256 * 1024, ...options.bufferChars };
    this.exitTtlMs = options.exitTtlMs ?? 10 * 60 * 1000;
    this.maxExitRecords = options.maxExitRecords ?? 128;
    this.frameWindowMs = options.frameWindowMs ?? 16;
    this.maxFrameBytes = options.maxFrameBytes ?? 256 * 1024;
    this.onShutdown = options.onShutdown;
  }

  /** 一条新的连接进来了。 */
  connect(connection: HostConnection): HostLink {
    const link: HostLink = {
      streams: new Map(),
      handshaken: false,
      ended: false,
      send: (frame) => connection.send(frame),
      receive: (line) => this.receive(link, line, connection),
      end: () => this.endLink(link),
    };
    this.links.add(link);
    return link;
  }

  /** 还留着的会话，包括刚结束、还在保留期内的那些。 */
  listSessions(): HostSessionInfo[] {
    this.purgeExited();
    return [...this.sessions.values()].map(infoOf);
  }

  /** 还连着的主进程连接数。 */
  connectionCount(): number {
    return this.links.size;
  }

  /** 还活着的会话数。 */
  liveSessionCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.alive) count += 1;
    }
    return count;
  }

  /** 结束全部活着的会话。退出随后以 exit 帧通知各连接。 */
  killAll(): void {
    for (const session of this.sessions.values()) {
      if (!session.alive || session.handle === null) continue;
      try {
        session.handle.kill();
      } catch {
        // 已经在退出的路上，随后的 exit 才是事实来源。
      }
    }
  }

  private receive(link: HostLink, line: string, connection: HostConnection): void {
    const frame = parseFrame(line);
    if (frame === null) {
      if (link.handshaken) this.replyError(link, null, 'bad-frame', '无法解析这一帧');
      return;
    }
    if (frame.t === 'hello') {
      this.hello(link, frame, connection);
      return;
    }
    if (!link.handshaken) {
      this.replyError(link, frame.id, 'not-handshaken', '先握手');
      connection.close();
      return;
    }
    try {
      this.dispatch(link, frame);
    } catch (error) {
      if (error instanceof FrameError) this.replyError(link, frame.id, error.code, error.message);
      else throw error;
    }
  }

  private hello(link: HostLink, frame: RawFrame, connection: HostConnection): void {
    const id = requireId(frame);
    const hostRange: ProtocolRange = { min: PROTOCOL_MIN, max: PROTOCOL_MAX };
    const clientRange = readRange(frame.protocol);
    // 先验对方，再谈版本。令牌不对的连接从这里得不到任何东西。
    const challenge = field.string(frame, 'challenge');
    const proof = field.string(frame, 'proof');
    if (!proofMatches(proveToken(this.token, 'client', challenge), proof)) {
      link.send({ t: 'rejected', id, reason: 'bad-proof', hostProtocol: hostRange });
      connection.close();
      return;
    }
    const protocol = clientRange === null ? null : negotiateProtocol(clientRange, hostRange);
    if (protocol === null) {
      link.send({ t: 'rejected', id, reason: 'protocol-unsupported', hostProtocol: hostRange });
      connection.close();
      return;
    }
    link.handshaken = true;
    link.send({
      t: 'welcome',
      id,
      protocol,
      host: { name: HOST_NAME, version: this.version, pid: process.pid },
      proof: proveToken(this.token, 'host', challenge),
      sessions: this.listSessions(),
    });
  }

  private dispatch(link: HostLink, frame: RawFrame): void {
    switch (frame.t) {
      case 'open':
        this.attach(link, frame, 'open');
        break;
      case 'ensure':
        this.attach(link, frame, 'ensure');
        break;
      case 'attach':
        this.attach(link, frame, 'attach');
        break;
      case 'detach': {
        const streamId = field.string(frame, 'streamId');
        const sessionId = link.streams.get(streamId);
        if (sessionId !== undefined) {
          link.streams.delete(streamId);
          this.sessions.get(sessionId)?.listeners.get(link)?.delete(streamId);
        }
        break;
      }
      case 'write':
        this.write(field.string(frame, 'sessionId'), field.string(frame, 'dataBase64'));
        break;
      case 'resize':
        this.resize(field.string(frame, 'sessionId'), field.int(frame, 'cols'), field.int(frame, 'rows'));
        break;
      case 'kill':
        this.kill(field.string(frame, 'sessionId'));
        break;
      case 'ack':
        this.ack(field.string(frame, 'sessionId'), field.int(frame, 'seq'));
        break;
      case 'list':
        link.send({ t: 'sessions', id: requireId(frame), sessions: this.listSessions() });
        break;
      case 'foreground':
        void this.foreground(link, frame);
        break;
      case 'shutdown-if-idle': {
        // 同一次派发内检查并交给入口关闭监听，不能根据安装器之前读到的清单结束会话。
        const released = this.liveSessionCount() === 0 && this.connectionCount() === 1 && !!this.onShutdown;
        link.send({ t: 'idle-result', id: requireId(frame), released });
        if (released) this.onShutdown?.();
        break;
      }
      case 'shutdown':
        link.send({ t: 'ok', id: requireId(frame) });
        this.killAll();
        this.onShutdown?.();
        break;
      default:
        // 不认识的请求明确回绝，不认识的通知忽略：新主进程对接旧宿主时不会卡死（DP-14）。
        if (frame.id !== null) {
          this.replyError(link, frame.id, 'unknown-request', `宿主不认识请求“${frame.t.slice(0, 40)}”`);
        }
    }
  }

  /**
   * open：新建，重名就失败。ensure：有同名的活会话就接上去，没有才新建。
   * attach：只接已有的会话。三种都带着一个订阅号，之后帧按订阅号送过去。
   */
  private attach(link: HostLink, frame: RawFrame, mode: 'open' | 'ensure' | 'attach'): void {
    const id = requireId(frame);
    const streamId = field.string(frame, 'streamId');
    if (link.streams.has(streamId)) throw new FrameError('stream-exists', '这个订阅号已经在用了');
    const spec = mode === 'attach' ? null : readSpec(frame.spec);
    const sessionId = spec === null ? field.string(frame, 'sessionId') : spec.id;
    let session = this.sessions.get(sessionId) ?? null;
    if (mode === 'attach' && session === null) {
      throw new FrameError('not-found', `没有名为“${sessionId}”的终端会话`);
    }
    if (session !== null && session.alive) {
      const taken = mode === 'open' || (spec !== null && (session.kind !== spec.kind || session.threadId !== spec.threadId));
      if (taken) throw new FrameError('session-exists', `“${sessionId}”已经有一个活着的终端会话`);
    }
    // 已经结束的同名会话给新进程让位。
    if (session !== null && !session.alive && mode !== 'attach') session = null;
    const created = session === null;
    if (created) session = spec === null ? null : this.spawn(spec);
    if (session === null) throw new FrameError('bad-params', '缺少新建会话需要的信息');

    // 从哪里开始补发。ensure 有两种：接着主进程确认记下的地方，或者从头；别的从对方给的游标之后。
    let from = 1;
    let dropped = 0;
    if (!created) {
      const requested =
        mode === 'ensure' ? (frame.replay === 'buffered' ? 0 : session.ackedSeq) : (field.optionalInt(frame, 'fromSeq') ?? 0);
      from = requested + 1;
      const oldest = session.ring[0]?.seq ?? session.nextSeq;
      if (from < oldest) {
        dropped = oldest - from;
        from = oldest;
      }
    }
    const replay = session.ring.filter((record) => record.seq >= from);

    if (session.alive) {
      link.streams.set(streamId, session.id);
      const streamIds = session.listeners.get(link) ?? new Set<string>();
      streamIds.add(streamId);
      session.listeners.set(link, streamIds);
    }
    link.send({ t: 'attached', id, session: infoOf(session), created, replay, dropped });
    // 接到一个已经结束的会话：补完输出立刻把结果告诉对方，免得它一直等。
    if (session.exit !== null) {
      link.send({
        t: 'exit',
        sessionId: session.id,
        exitCode: session.exit.exitCode,
        signal: session.exit.signal,
        at: session.exit.at,
      });
    }
  }

  private async foreground(link: HostLink, frame: RawFrame): Promise<void> {
    const id = requireId(frame);
    const sessionId = field.string(frame, 'sessionId');
    try {
      const session = this.sessions.get(sessionId);
      if (session === undefined) throw new FrameError('not-found', `没有名为“${sessionId}”的终端会话`);
      const sample = session.alive ? await this.sampler.refresh(session.id) : null;
      link.send({ t: 'foreground', id, sessionId, foreground: sample });
    } catch (error) {
      if (error instanceof FrameError) this.replyError(link, id, error.code, error.message);
      else throw error;
    }
  }

  private replyError(link: HostLink, id: number | null, code: HostErrorCode, message: string): void {
    link.send({ t: 'error', id, code, message });
  }

  private endLink(link: HostLink): void {
    if (link.ended) return;
    link.ended = true;
    for (const sessionId of new Set(link.streams.values())) this.sessions.get(sessionId)?.listeners.delete(link);
    link.streams.clear();
    this.links.delete(link);
  }

  private spawn(spec: HostSessionSpec): Session {
    const previous = this.sessions.get(spec.id) ?? null;
    const cols = spec.cols ?? DEFAULT_COLS;
    const rows = spec.rows ?? DEFAULT_ROWS;
    let handle: PtyHandle;
    try {
      // 环境变量原样交给后端。宿主自己的环境不并进去，否则服务进程里的凭据会漏给智能体（FR-PRV-03）。
      handle = this.backend.spawn({ command: spec.command, cwd: spec.cwd, env: spec.env ?? {}, cols, rows });
    } catch (error) {
      throw new FrameError('spawn-failed', describe(error));
    }
    const session: Session = {
      id: spec.id,
      kind: spec.kind,
      threadId: spec.threadId,
      pid: handle.pid,
      cwd: spec.cwd,
      command: spec.command,
      cols,
      rows,
      createdAt: this.now(),
      nextSeq: previous === null ? 1 : previous.nextSeq,
      lastSeq: previous === null ? 0 : previous.lastSeq,
      ackedSeq: 0,
      ring: [],
      ringChars: 0,
      maxRingChars: this.bufferChars[spec.kind],
      alive: true,
      exit: null,
      handle,
      buffer: new OutputBuffer((data) => this.emitFrame(session, data), this.frameWindowMs),
      listeners: new Map(),
    };
    this.sessions.set(session.id, session);
    this.exits = this.exits.filter((id) => id !== spec.id);
    this.sampler.watch(session.id, handle.pid);
    handle.onData((data) => session.buffer.push(Buffer.from(data.buffer, data.byteOffset, data.byteLength)));
    handle.onExit((exit) => this.onExit(session, exit));
    return session;
  }

  /** 一个会话来了输出：切开、编号、带上前台进程组，发给订阅者并留一份供补发。 */
  private emitFrame(session: Session, data: Buffer): void {
    if (data.length === 0) return;
    const at = this.now();
    for (let offset = 0; offset < data.length; offset += this.maxFrameBytes) {
      const chunk = data.subarray(offset, offset + this.maxFrameBytes);
      const seq = session.nextSeq;
      session.nextSeq += 1;
      session.lastSeq = seq;
      const record: HostFrameRecord = {
        seq,
        dataBase64: chunk.toString('base64'),
        foreground: this.sampler.request(session.id),
        at,
      };
      session.ring.push(record);
      session.ringChars += record.dataBase64.length;
      while (session.ringChars > session.maxRingChars && session.ring.length > 1) {
        const dropped = session.ring.shift();
        if (dropped !== undefined) session.ringChars -= dropped.dataBase64.length;
      }
      for (const [link, streamIds] of session.listeners) {
        for (const streamId of streamIds) link.send({ t: 'frame', streamId, sessionId: session.id, ...record });
      }
    }
  }

  private onExit(session: Session, exit: PtyExit): void {
    if (session.exit !== null) return;
    session.handle = null;
    session.alive = false;
    // 退出前的最后一段输出一定冲干净，不丢尾巴。
    session.buffer.flush();
    const at = this.now();
    session.exit = { exitCode: exit.exitCode, signal: exit.signal, at };
    this.sampler.unwatch(session.id);
    for (const link of session.listeners.keys()) releaseSession(link, session.id);
    session.listeners.clear();
    this.exits.push(session.id);
    this.purgeExited();
    for (const link of this.links) {
      link.send({ t: 'exit', sessionId: session.id, exitCode: exit.exitCode, signal: exit.signal, at });
    }
  }

  private purgeExited(): void {
    const cutoff = this.now() - this.exitTtlMs;
    while (this.exits.length > this.maxExitRecords || exitedBefore(this.sessions.get(this.exits[0] ?? ''), cutoff)) {
      const id = this.exits.shift();
      const session = id === undefined ? undefined : this.sessions.get(id);
      // 已经被同名的新会话顶替的 id 不在这里，不会误删活着的会话。
      if (id !== undefined && session !== undefined && session.exit !== null) this.sessions.delete(id);
    }
  }

  private write(sessionId: string, dataBase64: string): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined || !session.alive || session.handle === null) return;
    session.handle.write(Buffer.from(dataBase64, 'base64'));
  }

  private resize(sessionId: string, cols: number, rows: number): void {
    if (cols < 1 || rows < 1 || cols > MAX_DIMENSION || rows > MAX_DIMENSION) {
      throw new FrameError('bad-params', '终端尺寸超出范围');
    }
    const session = this.sessions.get(sessionId);
    if (session === undefined || !session.alive || session.handle === null) return;
    try {
      session.handle.resize(cols, rows);
      session.cols = cols;
      session.rows = rows;
    } catch {
      // 进程刚好退出的瞬间改窗口大小会抛错；随后的 exit 帧才是事实来源。
    }
  }

  private kill(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined || !session.alive || session.handle === null) return;
    try {
      session.handle.kill();
    } catch {
      // 同上。
    }
  }

  private ack(sessionId: string, seq: number): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return;
    session.ackedSeq = Math.min(Math.max(session.ackedSeq, seq), session.nextSeq - 1);
  }
}

/** 某个会话结束了，这个连接名下属于它的订阅一并作废。 */
function releaseSession(link: HostLink, sessionId: string): void {
  for (const [streamId, id] of link.streams) {
    if (id === sessionId) link.streams.delete(streamId);
  }
}

/**
 * 输出合并。终端类程序会连续吐出很多小块，逐块变成帧既慢又占序号，所以攒一小段时间再发。
 * 进程退出前一定冲干净，不丢尾巴。
 */
class OutputBuffer {
  private readonly flushTo: (data: Buffer) => void;
  private readonly windowMs: number;
  private chunks: Buffer[] = [];
  private size = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(flushTo: (data: Buffer) => void, windowMs: number) {
    this.flushTo = flushTo;
    this.windowMs = windowMs;
  }

  push(data: Buffer): void {
    this.chunks.push(data);
    this.size += data.length;
    if (this.size >= 64 * 1024) {
      this.flush();
      return;
    }
    if (this.timer === null) {
      this.timer = setTimeout(() => this.flush(), this.windowMs);
      this.timer.unref();
    }
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.chunks.length === 0) return;
    const data = Buffer.concat(this.chunks);
    this.chunks = [];
    this.size = 0;
    this.flushTo(data);
  }
}

function infoOf(session: Session): HostSessionInfo {
  const info: HostSessionInfo = {
    id: session.id,
    kind: session.kind,
    threadId: session.threadId,
    pid: session.pid,
    cwd: session.cwd,
    command: session.command,
    cols: session.cols,
    rows: session.rows,
    createdAt: session.createdAt,
    lastSeq: session.lastSeq,
    alive: session.alive,
  };
  if (session.exit !== null) {
    info.exitCode = session.exit.exitCode;
    info.signal = session.exit.signal;
    info.exitedAt = session.exit.at;
  }
  return info;
}

function requireId(frame: RawFrame): number {
  if (frame.id === null) throw new FrameError('bad-params', '请求缺少编号');
  return frame.id;
}

function readRange(value: unknown): ProtocolRange | null {
  if (typeof value !== 'object' || value === null) return null;
  const { min, max } = value as { min?: unknown; max?: unknown };
  return typeof min === 'number' && typeof max === 'number' ? { min, max } : null;
}

function readSpec(value: unknown): HostSessionSpec {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new FrameError('bad-params', '帧里缺少新建会话需要的信息');
  }
  const raw = value as Record<string, unknown>;
  const id = field.string(raw, 'id');
  const kind = field.string(raw, 'kind');
  const command = field.stringArray(raw, 'command');
  if (kind !== 'agent' && kind !== 'user') throw new FrameError('bad-params', '会话种类只能是 agent 或 user');
  if (!SESSION_ID.test(id)) {
    throw new FrameError('bad-params', '会话 id 只能由字母、数字、冒号、下划线、短横线组成，最长 128 个字符');
  }
  if (command.length === 0) throw new FrameError('bad-params', 'command 不能为空');
  const spec: HostSessionSpec = {
    id,
    kind,
    threadId: field.string(raw, 'threadId'),
    command,
    cwd: field.string(raw, 'cwd'),
  };
  if (raw.env !== undefined) spec.env = field.strings(raw, 'env');
  const cols = field.optionalInt(raw, 'cols');
  const rows = field.optionalInt(raw, 'rows');
  if (cols !== undefined) spec.cols = cols;
  if (rows !== undefined) spec.rows = rows;
  return spec;
}

function exitedBefore(session: Session | undefined, cutoff: number): boolean {
  return session !== undefined && session.exit !== null && session.exit.at < cutoff;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
