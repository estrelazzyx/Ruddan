import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import type { ForegroundSample, HostExit, HostSessionInfo, OutputFrame, StreamHandlers } from '@marina/terminal-host';
import type { Db } from '../db.ts';
import { DEFAULT_MAX_SAMPLE_AGE_MS, classifyForeground } from './foreground.ts';
import { listSessionPorts } from './ports.ts';
import { Scrollback } from './scrollback.ts';
import { TerminalStore } from './store.ts';
import type {
  ForegroundState,
  ListeningPort,
  SessionPorts,
  TerminalFrame,
  TerminalHostPort,
  TerminalRecord,
  TerminalScrollback,
  TerminalState,
  ThreadTerminals,
} from './types.ts';

const MAX_DIMENSION = 10000;
const CLOSE_TIMEOUT_MS = 3000;

export interface TerminalServiceOptions {
  db: Db;
  host: TerminalHostPort;
  now?: () => number;
  /** 哪些程序名算智能体，用来判断用户终端里现在前台是不是一个智能体（FR-TRM-06）。 */
  agentPrograms?: () => Iterable<string>;
  /** 查监听端口（FR-TRM-05）。默认用 ps 和 lsof。 */
  listPorts?: (leaderPid: number) => Promise<{ ports: ListeningPort[]; unavailable: string | null }>;
  /** 用户终端启动什么。默认是登录 shell。 */
  shellCommand?: (cwd: string) => { command: string[]; env?: Record<string, string> };
  /** 每个用户终端留在内存里的滚屏上限。 */
  maxScrollbackBytes?: number;
  /** 前台样本超过这个岁数就不再拿来下结论。 */
  maxSampleAgeMs?: number;
}

export interface OpenTerminalInput {
  threadId: string;
  /** 在哪个目录里打开。应该是线程的工作目录。 */
  cwd: string;
  cols?: number;
  rows?: number;
}

/** 启动时和宿主对账的结果。 */
export interface SyncReport {
  /** 宿主里还活着的会话，已经接上订阅。 */
  live: TerminalRecord[];
  /** 主进程不在的时候结束的会话，退出结果已经记下。 */
  exited: TerminalRecord[];
  /** 记录上写着还活着、宿主里却已经没有了的会话。怎么结束的无从得知。 */
  lost: TerminalRecord[];
}

/**
 * 服务端的终端模块：管理用户终端，给所有终端会话记账，回答“前台是谁”“开了哪些端口”。
 *
 * 智能体终端不在这里建（那是宿主版 PTY 驱动的事），建好之后用 track 告诉这里一声；
 * 用户终端由 open 创建。两者的记录分开读，见 listForThread。
 */
export class TerminalService {
  private readonly store: TerminalStore;
  private readonly host: TerminalHostPort;
  private readonly now: () => number;
  private readonly agentPrograms: () => Iterable<string>;
  private readonly listPorts: (leaderPid: number) => Promise<{ ports: ListeningPort[]; unavailable: string | null }>;
  private readonly shellCommand: (cwd: string) => { command: string[]; env?: Record<string, string> };
  private readonly maxScrollbackBytes: number;
  private readonly maxSampleAgeMs: number;
  /** 内存里的记录。没结束的一直留着；结束了的在收到退出通知之前也在。 */
  private readonly known = new Map<string, TerminalRecord>();
  private readonly subscriptions = new Map<string, { stop(): void }>();
  private readonly scrollbacks = new Map<string, Scrollback>();
  private readonly latest = new Map<string, ForegroundSample | null>();
  /** 登记时宿主报的最后一帧序号。重新接上智能体终端时从这里之后开始收。 */
  private readonly hostSeq = new Map<string, number>();
  private readonly waitingEnd = new Map<string, (record: TerminalRecord) => void>();
  private readonly frameListeners = new Set<(frame: TerminalFrame) => void>();
  private readonly endListeners = new Set<(record: TerminalRecord) => void>();
  private readonly offExit: () => void;
  private closed = false;

  constructor(options: TerminalServiceOptions) {
    this.host = options.host;
    this.now = options.now ?? Date.now;
    this.agentPrograms = options.agentPrograms ?? (() => []);
    this.listPorts = options.listPorts ?? ((leaderPid) => listSessionPorts({ sessionId: '', leaderPid }));
    this.shellCommand = options.shellCommand ?? loginShell;
    this.maxScrollbackBytes = options.maxScrollbackBytes ?? 256 * 1024;
    this.maxSampleAgeMs = options.maxSampleAgeMs ?? DEFAULT_MAX_SAMPLE_AGE_MS;
    this.store = new TerminalStore(options.db);
    for (const record of this.store.live()) this.known.set(record.id, record);
    this.offExit = this.host.onSessionExit((exit) => this.onExit(exit));
  }

  get(id: string): TerminalRecord | null {
    const cached = this.known.get(id);
    if (cached !== undefined) return cached;
    const stored = this.store.get(id);
    if (stored !== null && stored.endedAt === null) this.known.set(id, stored);
    return stored;
  }

  /** 一个线程名下的终端，智能体的和用户的分开给（FR-TRM-03）。 */
  listForThread(threadId: string): ThreadTerminals {
    const agent = this.store.agentOf(threadId);
    return {
      agent: agent === null ? null : this.stateOf(agent),
      users: this.store.userTerminals(threadId).map((record) => this.stateOf(record)),
    };
  }

  /** 宿主里出现了一个会话。宿主版 PTY 驱动建好智能体终端之后调用。 */
  async track(info: HostSessionInfo): Promise<TerminalRecord> {
    const record = this.register(info);
    if (info.alive) await this.watch(record.id);
    return record;
  }

  /**
   * 和宿主对账。启动时调一次：主进程不在的那段时间里，宿主里的终端照常运行、照常结束，
   * 这里的记录要跟上事实，而不是停在主进程退出前的那一刻。
   */
  async sync(): Promise<SyncReport> {
    const report: SyncReport = { live: [], exited: [], lost: [] };
    const hosted = new Map((await this.host.list()).map((info) => [info.id, info]));
    for (const info of hosted.values()) {
      const record = this.register(info);
      if (info.alive) {
        report.live.push(record);
        await this.watch(record.id);
      } else {
        report.exited.push(record);
      }
    }
    for (const record of this.store.live()) {
      if (hosted.has(record.id)) continue;
      const lost = this.finish(record, { at: this.now(), exitCode: null, exitSignal: null, reason: 'lost' });
      if (lost !== null) report.lost.push(lost);
    }
    return report;
  }

  /** 在线程的工作目录里打开一个用户终端（FR-TRM-01）。 */
  async open(input: OpenTerminalInput): Promise<TerminalRecord> {
    if (typeof input.threadId !== 'string' || input.threadId.length === 0 || input.threadId.length > 128) {
      throw new Error('threadId 不合法');
    }
    let isDirectory = false;
    try {
      isDirectory = statSync(input.cwd).isDirectory();
    } catch {
      // 目录不存在，按不是目录处理。
    }
    if (!isDirectory) throw new Error(`无法打开终端：工作目录不存在：${input.cwd}`);
    const cols = input.cols ?? 120;
    const rows = input.rows ?? 40;
    const id = `us_${randomBytes(6).toString('hex')}`;
    const shell = this.shellCommand(input.cwd);
    const stream = this.bufferedStream(id);
    const attached = await this.host.open(
      { id, kind: 'user', threadId: input.threadId, command: shell.command, cwd: input.cwd, env: shell.env, cols, rows },
      stream.handlers,
    );
    if (this.closed || attached.session.alive === false) {
      attached.stop();
      if (attached.session.alive === true) await this.host.kill(id).catch(() => {});
    }
    const record = this.register(attached.session);
    if (this.closed || !attached.session.alive) return record;
    this.subscriptions.set(id, attached);
    const buffer = new Scrollback(this.maxScrollbackBytes);
    this.scrollbacks.set(id, buffer);
    if (attached.dropped > 0) buffer.markTruncated();
    for (const frame of attached.replay) buffer.append(frame.data, frame.seq);
    stream.ready();
    return record;
  }

  /** 关一个用户终端。等宿主报来退出才返回，这样调用方拿到的就是最终结果。 */
  async closeTerminal(id: string): Promise<TerminalRecord> {
    const record = this.requireUser(id, '关闭');
    if (record.endedAt !== null) return record;
    const ended = new Promise<TerminalRecord>((resolve) => {
      const timer = setTimeout(() => resolve(this.get(id) ?? record), CLOSE_TIMEOUT_MS);
      timer.unref();
      this.waitingEnd.set(id, (final) => {
        clearTimeout(timer);
        resolve(final);
      });
    });
    await this.host.kill(id);
    return ended;
  }

  /** 忘掉一个已经结束的终端。还活着的得先关。 */
  forget(id: string): void {
    const record = this.get(id);
    if (record === null) return;
    if (record.endedAt === null) throw new Error('这个终端还活着，先把它关掉');
    this.store.remove(id);
    this.known.delete(id);
    this.latest.delete(id);
    this.hostSeq.delete(id);
  }

  /** 往用户终端里写。智能体终端的输入要走线程自己的入口，这里不代劳。 */
  async write(id: string, data: Uint8Array | string): Promise<void> {
    const record = this.requireUser(id, '输入');
    if (record.endedAt !== null) throw new Error('这个终端已经结束，输入没有送达');
    await this.host.write(id, data);
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > MAX_DIMENSION || rows > MAX_DIMENSION) {
      throw new Error('终端尺寸超出范围');
    }
    const record = this.requireUser(id, '调整大小');
    if (record.endedAt !== null) throw new Error('这个终端已经结束，改不了大小');
    await this.host.resize(id, cols, rows);
    if (this.closed || this.get(id)?.endedAt !== null) return;
    const resized = { ...record, cols, rows };
    this.known.set(id, resized);
    this.store.upsert(resized);
  }

  /** 用户终端当前的滚屏。进程结束后缓冲区即失效，所以结束了就没有内容。 */
  snapshot(id: string, maxBytes = this.maxScrollbackBytes): TerminalScrollback {
    this.requireUser(id, '读取');
    const scrollback = this.scrollbacks.get(id);
    if (scrollback === undefined || !Number.isInteger(maxBytes) || maxBytes < 0) {
      return { dataBase64: '', seq: 0, truncated: false };
    }
    return scrollback.snapshot(maxBytes);
  }

  /** 现在终端的前台是谁。向宿主重新采一次样再判断（FR-TRM-06）。 */
  async foreground(id: string): Promise<ForegroundState> {
    const record = this.get(id);
    if (record === null || record.endedAt !== null) {
      return { kind: 'unknown', pgid: null, name: null, ageMs: null };
    }
    const sample = await this.host.foreground(id);
    this.latest.set(id, sample);
    return this.state(record, sample);
  }

  /** 这个终端的进程树里有哪些端口在监听（FR-TRM-05）。 */
  async ports(id: string): Promise<SessionPorts> {
    const record = this.get(id);
    if (record === null) return { sessionId: id, ports: [], unavailable: '没有这个终端' };
    if (record.endedAt !== null || record.pid === null) {
      return { sessionId: id, ports: [], unavailable: '这个终端已经结束，没有在监听的端口' };
    }
    const found = await this.listPorts(record.pid);
    return { sessionId: id, ports: found.ports, unavailable: found.unavailable };
  }

  /** 有终端输出时调用。帧来自宿主，带着当时采到的前台进程组。 */
  onFrame(listener: (frame: TerminalFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  /** 有终端结束时调用，带上最终的记录。 */
  onEnded(listener: (record: TerminalRecord) => void): () => void {
    this.endListeners.add(listener);
    return () => {
      this.endListeners.delete(listener);
    };
  }

  /** 服务关闭。只断开订阅，不结束任何终端：它们在宿主里，主进程关了也还在（FR-TRM-07）。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const subscription of this.subscriptions.values()) subscription.stop();
    this.subscriptions.clear();
    this.offExit();
    this.frameListeners.clear();
    this.endListeners.clear();
  }

  // 回复与首帧可能在同一次套接字读取中到达。先恢复滚屏，再按顺序交付实时帧。
  private bufferedStream(id: string) {
    let early: OutputFrame[] | null = [];
    const handlers: StreamHandlers = { onFrame: frame => {
      if (early) early.push(frame);
      else this.handleFrame(id, frame);
    } };
    return { handlers, ready: () => {
      for (const frame of early ?? []) this.handleFrame(id, frame);
      early = null;
    } };
  }

  private async watch(id: string): Promise<void> {
    if (this.closed || this.subscriptions.has(id)) return;
    const record = this.get(id);
    if (record === null || record.endedAt !== null) return;
    if (record.kind === 'user' && !this.scrollbacks.has(id)) this.scrollbacks.set(id, new Scrollback(this.maxScrollbackBytes));
    try {
      // 用户终端：把宿主还留着的输出补进滚屏，所以主进程重启之后画面还在。
      // 智能体终端的输出归线程自己的缓冲管，这里只要新出的帧，用来跟前台进程组。
      const stream = this.bufferedStream(id);
      const attached = await this.host.attach(id, record.kind === 'user' ? 0 : (this.hostSeq.get(id) ?? 0), stream.handlers);
      if (this.closed) {
        attached.stop();
        return;
      }
      this.subscriptions.set(id, attached);
      // 补发下来的是历史，不算新输出，只进滚屏，不惊动订阅者。
      const scrollback = this.scrollbacks.get(id);
      for (const frame of attached.replay) {
        scrollback?.append(frame.data, frame.seq);
        this.latest.set(id, frame.foreground);
      }
      // 宿主没留住的更早输出补不回来。滚屏上要标明画面不是从头开始的，不能让人以为前面什么都没有。
      if (attached.dropped > 0) scrollback?.markTruncated();
      stream.ready();
    } catch {
      // 接不上就先不接。记录还在，下次对账时会再试。
    }
  }

  private register(info: HostSessionInfo): TerminalRecord {
    this.hostSeq.set(info.id, info.lastSeq);
    const existing = this.known.get(info.id) ?? this.store.get(info.id);
    const record: TerminalRecord = {
      id: info.id,
      kind: info.kind,
      threadId: info.threadId,
      pid: info.pid,
      cwd: info.cwd,
      command: info.command,
      cols: info.cols,
      rows: info.rows,
      createdAt: info.createdAt,
      endedAt: info.alive ? null : (info.exitedAt ?? existing?.endedAt ?? this.now()),
      exitCode: info.alive ? null : (info.exitCode ?? null),
      exitSignal: info.alive ? null : (info.signal ?? null),
      endReason: info.alive ? null : 'exited',
    };
    this.known.set(info.id, record);
    this.store.upsert(record);
    return record;
  }

  private handleFrame(id: string, frame: OutputFrame): void {
    const record = this.known.get(id);
    if (record === undefined || record.endedAt !== null) return;
    this.latest.set(id, frame.foreground);
    if (record.kind === 'user') this.scrollbacks.get(id)?.append(frame.data, frame.seq);
    for (const listener of this.frameListeners) {
      listener({
        terminalId: id,
        threadId: record.threadId,
        kind: record.kind,
        seq: frame.seq,
        data: frame.data,
        foreground: frame.foreground,
        at: frame.at,
      });
    }
  }

  private onExit(exit: HostExit): void {
    const record = this.known.get(exit.sessionId);
    if (record === undefined) {
      // 不是这里记过的会话。把宿主留着的记录找出来补上，再记结束。
      void this.host
        .list()
        .then((infos) => {
          const info = infos.find((item) => item.id === exit.sessionId);
          if (info !== undefined) {
            const found = this.register({ ...info, alive: false, exitCode: exit.exitCode, signal: exit.signal, exitedAt: exit.at });
            this.finish(found, { at: exit.at, exitCode: exit.exitCode, exitSignal: exit.signal, reason: 'exited' });
          }
        })
        .catch(() => {});
      return;
    }
    this.finish(record, { at: exit.at, exitCode: exit.exitCode, exitSignal: exit.signal, reason: 'exited' });
  }

  /** 已经结束的记录不会被改写：第一次报来的退出结果为准。 */
  private finish(
    record: TerminalRecord,
    end: { at: number; exitCode: number | null; exitSignal: number | null; reason: 'exited' | 'lost' },
  ): TerminalRecord | null {
    if (record.endedAt !== null) return null;
    const ended: TerminalRecord = {
      ...record,
      endedAt: end.at,
      exitCode: end.exitCode,
      exitSignal: end.exitSignal,
      endReason: end.reason,
    };
    this.known.set(record.id, ended);
    this.store.upsert(ended);
    this.subscriptions.get(record.id)?.stop();
    this.subscriptions.delete(record.id);
    this.hostSeq.delete(record.id);
    // 进程结束，滚屏随之作废，和线程的输出缓冲同一个规矩。
    this.scrollbacks.delete(record.id);
    for (const listener of this.endListeners) listener(ended);
    this.waitingEnd.get(record.id)?.(ended);
    this.waitingEnd.delete(record.id);
    return ended;
  }

  private requireUser(id: string, action: string): TerminalRecord {
    const record = this.get(id);
    if (record === null) throw new Error(`没有这个终端：${id}`);
    if (record.kind !== 'user') throw new Error(`这是智能体的终端，不能从这里${action}`);
    return record;
  }

  frameState(id: string, sample: ForegroundSample | null): ForegroundState | null {
    const record = this.known.get(id);
    return record ? this.state(record, sample) : null;
  }

  private stateOf(record: TerminalRecord): TerminalState {
    return { record, foreground: this.state(record, this.latest.get(record.id) ?? null) };
  }

  private state(record: TerminalRecord, sample: ForegroundSample | null): ForegroundState {
    return {
      kind: classifyForeground({
        sample,
        leaderPid: record.pid,
        kind: record.kind,
        now: this.now(),
        agentPrograms: new Set(this.agentPrograms()),
        maxAgeMs: this.maxSampleAgeMs,
      }),
      pgid: sample === null ? null : sample.pgid,
      name: sample === null ? null : sample.name,
      ageMs: sample === null ? null : Math.max(0, this.now() - sample.sampledAt),
    };
  }
}

/**
 * 默认的用户终端：登录 shell，好让用户自己的环境变量生效。
 * 环境变量只给一份干净的底子，不带上服务进程自己的：从终端里启动的程序不该继承服务进程里的凭据（FR-PRV-03）。
 */
function loginShell(_cwd: string): { command: string[]; env: Record<string, string> } {
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot;
    if (!root || !isAbsolute(root)) throw new Error('Windows 系统目录不可用');
    const sys = join(root, 'System32');
    const cmd = join(sys, 'cmd.exe');
    const env: Record<string, string> = { SystemRoot: root, WINDIR: root, PATH: sys + ';' + root, ComSpec: cmd, TERM: 'xterm-256color' };
    for (const key of ['USERPROFILE', 'USERNAME', 'TEMP', 'TMP']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    return { command: [cmd, '/d'], env };
  }
  const shell = process.env.SHELL;
  const file = shell !== undefined && isAbsolute(shell) ? shell : '/bin/sh';
  // sh、dash、ash 这些不认 -l。其余的 shell（bash、zsh、fish……）用 -l 进入登录模式。
  const login = ['sh', 'dash', 'ash'].includes(basename(file)) ? [] : ['-l'];
  const env: Record<string, string> = {};
  const home = process.env.HOME;
  const user = process.env.USER || process.env.LOGNAME;
  const lang = process.env.LANG;
  if (home !== undefined && home !== '') env.HOME = home;
  if (user !== undefined && user !== '') {
    env.USER = user;
    env.LOGNAME = user;
  }
  if (lang !== undefined && lang !== '') env.LANG = lang;
  env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  env.TERM = 'xterm-256color';
  return { command: [file, ...login], env };
}
