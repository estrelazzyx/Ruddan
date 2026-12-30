import type { PtyBackend, PtyExit, PtyHandle, PtySpawnInput } from '../pty-backend.ts';
import type { TerminalHost } from '../host.ts';
import { newChallenge, proveToken, type RawFrame } from '../protocol.ts';

/**
 * 只给测试用的假件。不产生任何真实进程，输出和退出都由测试自己触发。
 */

export class FakePtyHandle implements PtyHandle {
  readonly pid: number;
  readonly writes: Uint8Array[] = [];
  readonly sizes: { cols: number; rows: number }[] = [];
  killed = false;
  exited = false;
  private readonly dataListeners = new Set<(data: Uint8Array) => void>();
  private readonly exitListeners = new Set<(exit: PtyExit) => void>();

  constructor(pid: number) {
    this.pid = pid;
  }

  onData(listener: (data: Uint8Array) => void): void {
    this.dataListeners.add(listener);
  }

  onExit(listener: (exit: PtyExit) => void): void {
    this.exitListeners.add(listener);
  }

  write(data: Uint8Array): void {
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
    this.sizes.push({ cols, rows });
  }

  kill(): void {
    this.killed = true;
  }

  /** 模拟程序输出了一段文字。 */
  emit(text: string): void {
    for (const listener of this.dataListeners) listener(Buffer.from(text, 'utf8'));
  }

  /** 模拟进程退出。 */
  end(exitCode = 0, signal: number | null = null): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of this.exitListeners) listener({ exitCode, signal });
  }

  written(): string {
    return Buffer.concat(this.writes.map((data) => Buffer.from(data))).toString('utf8');
  }
}

export class FakePtyBackend implements PtyBackend {
  readonly name = 'fake';
  readonly handles: FakePtyHandle[] = [];
  readonly inputs: PtySpawnInput[] = [];
  /** 设成非 null 时，之后每一次 spawn 都抛这个错。 */
  failure: Error | null = null;
  private nextPid = 1000;

  spawn(input: PtySpawnInput): PtyHandle {
    if (this.failure !== null) throw this.failure;
    this.inputs.push(input);
    const handle = new FakePtyHandle(this.nextPid);
    this.nextPid += 1;
    this.handles.push(handle);
    return handle;
  }

  latest(): FakePtyHandle {
    const handle = this.handles.at(-1);
    if (handle === undefined) throw new Error('还没有起过任何假进程');
    return handle;
  }
}

export const TEST_TOKEN = 'test-token-not-a-secret';

/** 一个假的前台进程组探针。测试让它返回什么就返回什么。 */
export class FakeForegroundProbe {
  pgrps = new Map<number, number>();
  names = new Map<number, string>();
  /** 设成非 null 时，之后的查询都抛这个错。 */
  failure: Error | null = null;
  /** 查过多少次前台进程组、查过多少次程序名，以及最后一次查的是哪些进程。 */
  queries = 0;
  nameQueries = 0;
  lastPids: number[] = [];

  async readForegroundPgrps(leaderPids: readonly number[]): Promise<Map<number, number>> {
    this.queries += 1;
    this.lastPids = [...leaderPids];
    if (this.failure !== null) throw this.failure;
    const result = new Map<number, number>();
    for (const pid of leaderPids) {
      const pgid = this.pgrps.get(pid);
      if (pgid !== undefined) result.set(pid, pgid);
    }
    return result;
  }

  async readLeaderName(pgid: number): Promise<string | null> {
    this.nameQueries += 1;
    return this.names.get(pgid) ?? null;
  }
}

/** 把帧直接递给宿主的一条“连接”，不经过套接字。 */
export class TestLink {
  readonly frames: RawFrame[] = [];
  readonly link: ReturnType<TerminalHost['connect']>;
  closed = false;
  private nextId = 1;

  constructor(host: TerminalHost) {
    this.link = host.connect({
      send: (frame) => {
        this.frames.push(frame as unknown as RawFrame);
      },
      close: () => {
        this.closed = true;
      },
    });
  }

  /** 发 hello，返回宿主的答复（可能是 welcome，也可能是 rejected）。 */
  handshakeReply(token = TEST_TOKEN, protocol: { min: number; max: number } = { min: 1, max: 1 }): Promise<RawFrame> {
    const challenge = newChallenge();
    return this.request({
      t: 'hello',
      protocol,
      challenge,
      proof: proveToken(token, 'client', challenge),
      client: { name: 'test', version: '0' },
    });
  }

  /** 用正确的令牌握手，直到通过为止。 */
  async handshake(): Promise<RawFrame> {
    const reply = await this.handshakeReply();
    if (reply.t !== 'welcome') throw new Error(`握手没有通过：${JSON.stringify(reply)}`);
    return reply;
  }

  request(frame: Record<string, unknown>): Promise<RawFrame> {
    const id = this.nextId;
    this.nextId += 1;
    this.link.receive(`${JSON.stringify({ ...frame, id })}\n`);
    return this.wait((candidate) => candidate.id === id, 5000);
  }

  /** 发一条通知（没有应答）。 */
  notify(frame: Record<string, unknown>): void {
    this.link.receive(`${JSON.stringify(frame)}\n`);
  }

  /** 发一行原始内容，用来测坏帧。 */
  raw(line: string): void {
    this.link.receive(line);
  }

  /** 等到第一帧满足条件的帧。超时就带着已有的帧报错。 */
  async wait(predicate: (frame: RawFrame) => boolean, timeoutMs = 5000): Promise<RawFrame> {
    const existing = this.frames.find(predicate);
    if (existing !== undefined) return existing;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const found = this.frames.find(predicate);
      if (found !== undefined) return found;
    }
    throw new Error(`等不到想要的帧。已有：${JSON.stringify(this.frames.slice(-8))}`);
  }

  of(type: string): RawFrame[] {
    return this.frames.filter((frame) => frame.t === type);
  }

  end(): void {
    this.link.end();
  }
}

export function frameText(frame: RawFrame): string {
  return Buffer.from(String(frame.dataBase64), 'base64').toString('utf8');
}
