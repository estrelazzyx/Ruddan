import { randomUUID } from 'node:crypto';
import type {
  Attached,
  ForegroundSample,
  HostExit,
  HostSessionInfo,
  HostSessionSpec,
  OutputFrame,
  StreamHandlers,
} from '@marina/terminal-host';
import type { TerminalHostPort } from '../types.ts';

/**
 * 只给测试用的假终端宿主。实现了服务端需要的那几个方法；会话、帧、退出都由测试触发，不起任何进程。
 */

export class FakeHost implements TerminalHostPort {
  readonly sessions = new Map<string, HostSessionInfo>();
  readonly opened: HostSessionSpec[] = [];
  readonly writes: { id: string; data: Uint8Array }[] = [];
  readonly resizes: { id: string; cols: number; rows: number }[] = [];
  readonly kills: string[] = [];
  /** 每次 attach 时对方要求的起点。 */
  readonly attachFrom: number[] = [];
  /** attach 时要补发的帧，按会话 id。 */
  readonly replay = new Map<string, OutputFrame[]>();
  /** attach 时要报的“想补但已经被挤掉的帧数”，按会话 id。 */
  readonly dropped = new Map<string, number>();
  /** foreground() 返回的样本，按会话 id。没有就是 null。 */
  readonly samples = new Map<string, ForegroundSample | null>();
  /** 设成非 null 时，之后的 open 和 attach 都抛这个错。 */
  failure: Error | null = null;
  private readonly now: () => number;
  private nextPid = 4000;
  private readonly streams = new Map<string, StreamHandlers>();
  private readonly exitListeners = new Set<(exit: HostExit) => void>();

  /** 时间戳由测试给，好和被测服务用的是同一个时钟。 */
  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  async list(): Promise<HostSessionInfo[]> {
    return [...this.sessions.values()].map((info) => ({ ...info, command: [...info.command] }));
  }

  async open(spec: HostSessionSpec, handlers: StreamHandlers = {}): Promise<Attached> {
    if (this.failure !== null) throw this.failure;
    if (this.sessions.get(spec.id)?.alive === true) throw new Error(`“${spec.id}”已经有一个活着的终端会话`);
    this.opened.push(spec);
    const info = this.put(spec);
    this.streams.set(spec.id, handlers);
    return { session: { ...info }, created: true, replay: [], dropped: 0, stop: () => this.streams.delete(spec.id) };
  }

  async attach(sessionId: string, fromSeq = 0, handlers: StreamHandlers = {}): Promise<Attached> {
    if (this.failure !== null) throw this.failure;
    const info = this.sessions.get(sessionId);
    if (info === undefined) throw new Error(`没有名为“${sessionId}”的终端会话`);
    this.attachFrom.push(fromSeq);
    this.streams.set(sessionId, handlers);
    return {
      session: { ...info },
      created: false,
      replay: this.replay.get(sessionId) ?? [],
      dropped: this.dropped.get(sessionId) ?? 0,
      stop: () => this.streams.delete(sessionId),
    };
  }

  async write(sessionId: string, data: Uint8Array | string): Promise<void> {
    this.writes.push({ id: sessionId, data: typeof data === 'string' ? Buffer.from(data, 'utf8') : data });
  }

  async resize(sessionId: string, cols: number, rows: number): Promise<void> {
    this.resizes.push({ id: sessionId, cols, rows });
    const info = this.sessions.get(sessionId);
    if (info !== undefined) {
      info.cols = cols;
      info.rows = rows;
    }
  }

  async kill(sessionId: string): Promise<void> {
    this.kills.push(sessionId);
  }

  async foreground(sessionId: string): Promise<ForegroundSample | null> {
    return this.samples.get(sessionId) ?? null;
  }

  onSessionExit(listener: (exit: HostExit) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  // ---- 测试用的触发器 ----

  /** 直接往宿主里放一个活着的会话（模拟驱动建好的智能体终端，或者上一次运行留下的终端）。 */
  put(spec: Partial<HostSessionSpec> & { id: string }): HostSessionInfo {
    const kind = spec.kind ?? 'user';
    const info: HostSessionInfo = {
      id: spec.id,
      kind,
      threadId: spec.threadId ?? `thread-${randomUUID()}`,
      pid: this.nextPid,
      cwd: spec.cwd ?? '/tmp',
      command: spec.command ?? ['/bin/sh'],
      cols: spec.cols ?? 80,
      rows: spec.rows ?? 24,
      createdAt: this.now(),
      lastSeq: 0,
      alive: true,
    };
    this.nextPid += 1;
    this.sessions.set(info.id, info);
    return info;
  }

  /** 会话输出了一段内容。 */
  frame(sessionId: string, seq: number, text: string, foreground: ForegroundSample | null = null): void {
    const info = this.sessions.get(sessionId);
    if (info === undefined || !info.alive) return;
    info.lastSeq = seq;
    this.streams.get(sessionId)?.onFrame?.({ sessionId, seq, data: Buffer.from(text, 'utf8'), foreground, at: this.now() });
  }

  /** 会话结束了，并通知所有监听者。 */
  exit(sessionId: string, exitCode = 0, signal: number | null = null): void {
    const info = this.sessions.get(sessionId);
    if (info === undefined || !info.alive) return;
    info.alive = false;
    info.exitCode = exitCode;
    info.signal = signal;
    info.exitedAt = this.now();
    this.streams.delete(sessionId);
    const exit: HostExit = { sessionId, exitCode, signal, at: info.exitedAt };
    for (const listener of this.exitListeners) listener(exit);
  }

  /** 把一个会话从宿主里彻底抹掉，相当于宿主清掉了它的退出记录。 */
  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  written(sessionId: string): string {
    return Buffer.concat(this.writes.filter((item) => item.id === sessionId).map((item) => Buffer.from(item.data))).toString('utf8');
  }
}

export const sample = (pgid: number, name: string, sampledAt: number): ForegroundSample => ({ pgid, name, sampledAt });
