import { accessSync, constants, statSync } from 'node:fs';
import { PTY_CAPABILITIES } from '@marina/provider-pty';
import type { ProviderAdapter, ProviderEvent, ProviderSession, StartSessionInput } from '@marina/provider-core';
import type { Attached, HostExit, OutputFrame, TerminalHostClient } from './client.ts';
import type { HostSessionInfo } from './protocol.ts';

/**
 * 宿主版 PTY 驱动：能力和 packages/provider-pty 完全一样，区别只在伪终端起在哪里。
 * 原来起在主进程里，主进程一退出智能体就跟着没了；现在起在终端宿主里，
 * 主进程升级或崩溃之后，同一个线程再次收到输入时会接回原来那个还活着的终端（FR-TRM-07）。
 */

/** 驱动只用到客户端的这几样。写成结构类型，测试里可以换成桩。 */
export type TerminalHostLike = Pick<
  TerminalHostClient,
  'connected' | 'ensure' | 'write' | 'resize' | 'kill' | 'ack' | 'onClose'
>;

export interface HostPtyAdapterOptions {
  host: TerminalHostLike & Partial<Pick<TerminalHostClient, 'attach'>>;
  /** 启动恢复只允许订阅，进程已退出时绝不重新执行命令。 */
  attachOnly?: boolean;
  /** 登记进驱动表时用的名字。默认就是 'pty'：内核把它登记成 'pty'，就整体替换掉原来的驱动。 */
  id?: string;
  /** 会话进程的基础环境变量。线程自己带的 env 会盖在它上面。默认是主进程的环境。 */
  env?: Record<string, string>;
  /**
   * 每次接上一个会话（不管是不是新建的）之后调用一次，带上宿主报的会话信息。
   * 服务端的终端模块用它来记账，这样它不用自己去盯着宿主里多出了什么。
   */
  onSession?: (session: HostSessionInfo) => void;
}

const AGENT_SESSION_PREFIX = 'agent:';
const MAX_QUEUED_WRITES = 256;

/** 一个线程的智能体终端在宿主里的名字。线程 id 是什么，这个名字就是什么，重启后也找得回来。 */
export function agentSessionId(threadId: string): string {
  return `${AGENT_SESSION_PREFIX}${threadId}`;
}

export function createHostPtyAdapter(options: HostPtyAdapterOptions): ProviderAdapter {
  const host = options.host;
  const baseEnv = options.env ?? currentEnv();
  const sessions = new Set<LiveSession>();
  /**
   * 本进程已经往下发过输出的会话，记着发到哪一帧了。
   * 同一个会话在本进程里断了再接，就从那之后接着补，不重复；本进程没发过的（上个主进程留下的）从头补。
   */
  const emitted = new Map<string, number>();
  const onSession = options.onSession;
  host.onClose((reason) => {
    for (const session of sessions) session.connectionLost(reason);
  });

  return {
    id: options.id ?? 'pty',

    capabilities: PTY_CAPABILITIES,

    startSession(input: StartSessionInput, emit: (event: ProviderEvent) => void): ProviderSession {
      if (!host.connected) throw new Error('终端宿主还没有连上');
      if (!options.attachOnly) checkSpawnable(input.command, input.cwd);
      if (options.attachOnly && !host.attach) throw new Error('宿主不支持恢复会话');
      const session = new LiveSession(host, input, emit, baseEnv, () => sessions.delete(session), onSession, emitted);
      sessions.add(session);
      session.start(options.attachOnly ? host.attach?.bind(host) : undefined);
      return session;
    },
  };
}

/**
 * 直接起进程时，程序不存在会在 spawn 那一步同步失败。现在进程在宿主里起，失败要晚一步才知道，
 * 所以先把最常见的两种原因在这里查掉，让“起不来”仍然是同步抛错，线程照样进入失败状态。
 */
function checkSpawnable(command: string[], cwd: string): void {
  const file = command[0];
  if (file === undefined) throw new Error('command is empty');
  let executable = false;
  try {
    executable = statSync(file).isFile();
    if (executable) accessSync(file, constants.X_OK);
  } catch {
    executable = false;
  }
  if (!executable) throw new Error(`找不到可执行的程序“${file}”`);
  let isDirectory = false;
  try {
    isDirectory = statSync(cwd).isDirectory();
  } catch {
    // 目录不存在，按不是目录处理。
  }
  if (!isDirectory) throw new Error(`无法在“${cwd}”里启动终端：工作目录不存在`);
}

class LiveSession implements ProviderSession {
  private readonly host: TerminalHostLike;
  private readonly input: StartSessionInput;
  private readonly emit: (event: ProviderEvent) => void;
  private readonly baseEnv: Record<string, string>;
  private readonly done: () => void;
  private readonly onSession: ((session: HostSessionInfo) => void) | undefined;
  private readonly emitted: Map<string, number>;
  private readonly sessionId: string;
  private state: 'starting' | 'ready' | 'broken' | 'exited' = 'starting';
  /** 这次接的是不是本进程已经发过输出的会话（断了再接）。 */
  private resumed = false;
  /** 接上之前收到的输入，接上后按顺序补发。 */
  private readonly queued: Uint8Array[] = [];
  private queuedResize: { cols: number; rows: number } | null = null;
  private killed = false;
  private stream: { stop(): void } | null = null;

  constructor(
    host: TerminalHostLike,
    input: StartSessionInput,
    emit: (event: ProviderEvent) => void,
    baseEnv: Record<string, string>,
    done: () => void,
    onSession: ((session: HostSessionInfo) => void) | undefined,
    emitted: Map<string, number>,
  ) {
    this.host = host;
    this.input = input;
    this.emit = emit;
    this.baseEnv = baseEnv;
    this.done = done;
    this.onSession = onSession;
    this.emitted = emitted;
    this.sessionId = agentSessionId(input.threadId);
  }

  get alive(): boolean {
    return this.state === 'starting' || this.state === 'ready';
  }

  private readonly early: OutputFrame[] = [];
  private earlyExit?: HostExit;

  start(attach?: TerminalHostClient['attach']): void {
    const input = this.input;
    this.resumed = this.emitted.has(this.sessionId);
    const handlers = {
      onFrame: (frame: OutputFrame) => {
        if (this.state === 'starting') this.early.push(frame);
        else this.onFrame(frame);
      },
      onExit: (exit: HostExit) => {
        if (this.state === 'starting') this.earlyExit = exit;
        else this.onExit(exit);
      },
    };
    const pending = attach ? attach(this.sessionId, 0, handlers) : this.host.ensure(
        {
          id: this.sessionId,
          kind: 'agent',
          threadId: input.threadId,
          command: input.command,
          cwd: input.cwd,
          // 和原来的 PTY 驱动一致：继承主进程的环境，线程自带的变量盖在上面。
          env: { ...this.baseEnv, ...input.env },
          cols: input.cols,
          rows: input.rows,
        },
        handlers,
        // 本进程没发过这个会话的输出，手里的画面就是空的（刚建的，或者上个主进程留下的）：
        // 把宿主还留着的输出从头补一遍，界面接上之后才看得到原来画到哪儿了（FR-TRM-07）。
        this.resumed ? 'acked' : 'buffered',
      );
    pending.then((attached) => this.attached(attached))
      .catch((error: unknown) => this.failed(`终端宿主没能启动会话：${describe(error)}`));
  }

  write(text: string): void {
    this.send(Buffer.from(toKeystrokes(text), 'utf8'));
  }

  /** 原始终端按键：不归一化换行、不补回车。 */
  writeRaw(data: string): void {
    this.send(Buffer.from(data, 'utf8'));
  }

  // 这一层没有结构化请求可答复。按选项答复是做不到的事，所以明确失败，不假装成功。
  respond(_requestId: string, response: { optionId: string } | { text: string }): void {
    if ('optionId' in response) throw new Error('终端驱动不支持按选项答复');
    this.write(response.text);
  }

  // 伪终端里按下 Ctrl-C：把键值写进终端，由智能体自己决定如何响应。
  interrupt(): void {
    this.send(Buffer.from('\x03', 'utf8'));
  }

  resize(cols: number, rows: number): void {
    if (this.state === 'ready') {
      void this.host.resize(this.sessionId, cols, rows).catch(() => {});
    } else if (this.state === 'starting') {
      this.queuedResize = { cols, rows };
    } else {
      throw new Error('会话已经结束，改不了终端大小');
    }
  }

  kill(): void {
    this.killed = true;
    // 不在这里把会话标成已结束：真正的退出由宿主报来，运行器收到 exited 才会把它摘掉。
    if (this.host.connected) void this.host.kill(this.sessionId).catch(() => {});
  }

  private send(data: Uint8Array): void {
    if (this.state === 'ready') {
      // 写失败说明连接已经坏了，随后的 onClose 会统一处理。
      void this.host.write(this.sessionId, data).catch(() => {});
      return;
    }
    // 还在接。输入先排着，接上以后按顺序补发；接不上就随会话一起失败，不会悄悄丢掉。
    if (this.state === 'starting' && this.queued.length < MAX_QUEUED_WRITES) {
      this.queued.push(data);
      return;
    }
    throw new Error('会话没有建立起来，这条输入没有送达');
  }

  private attached(attached: Attached): void {
    this.stream = attached;
    if (!this.alive) {
      attached.stop();
      return;
    }
    this.state = 'ready';
    const info = attached.session;
    const exit = this.earlyExit ?? (info.alive ? undefined : {
      sessionId: info.id, exitCode: info.exitCode ?? 1, signal: info.signal ?? null, at: info.exitedAt ?? Date.now(),
    });
    if (this.killed) {
      if (exit) this.onExit(exit);
      return;
    }
    this.emit({ type: 'started', pid: attached.session.pid });
    this.onSession?.(attached.session);
    for (const frame of attached.replay) this.onFrame(frame);
    if (this.resumed && attached.dropped > 0) {
      // 断线的那段时间里输出太多，宿主留不住全部。丢了多少要说出来，不能悄悄跳过。
      this.emit({
        type: 'turn.ended',
        reason: 'error',
        message: `重新接上终端时有 ${attached.dropped} 帧输出没能补回来`,
      });
    }
    // 从头补的时候 dropped 只是“比宿主缓冲还早的输出”：长跑的终端都会这样，不是故障，快照上的截断标记会说明画面不完整。
    for (const frame of this.early) this.onFrame(frame);
    this.early.length = 0;
    if (exit) return this.onExit(exit);
    const resize = this.queuedResize;
    if (resize !== null) this.resize(resize.cols, resize.rows);
    for (const data of this.queued) this.send(data);
    this.queued.length = 0;
  }

  private onFrame(frame: OutputFrame): void {
    if (!this.alive) return;
    this.emit({ type: 'output', data: frame.data });
    this.emitted.set(this.sessionId, frame.seq);
    // 记下来之后才告诉宿主“这一帧我有了”，重连时它就从这里之后补发，不会重复，也不会漏。
    void this.host.ack(this.sessionId, frame.seq).catch(() => {});
  }

  private onExit(exit: HostExit): void {
    if (!this.alive) return;
    this.state = 'exited';
    this.stream?.stop();
    this.done();
    // 同名的终端以后再起就是新的进程，没有画面可接。
    this.emitted.delete(this.sessionId);
    this.emit({ type: 'exited', exitCode: exit.exitCode, signal: exit.signal });
  }

  /**
   * 会话没能建立起来。原因作为一条错误写进线程，再补一个退出，好让运行器把它摘掉，
   * 下一次收到输入时会重新尝试。
   */
  private failed(message: string): void {
    if (!this.alive) return;
    this.state = 'broken';
    this.done();
    this.emit({ type: 'error', message });
    this.emit({ type: 'exited', exitCode: 1, signal: null });
  }

  /**
   * 与宿主的连接断了。终端可能还在宿主里跑着，也可能已经没了，这里无从证实，
   * 所以只说“状态未知”，不冒充一次退出（DP-10）。没来得及启动的会话按启动失败处理。
   */
  connectionLost(reason: string): void {
    if (!this.alive) return;
    const wasRunning = this.state === 'ready';
    if (wasRunning) {
      this.state = 'broken';
      this.done();
      this.emit({ type: 'turn.ended', reason: 'error', message: `${reason}；无法确认这个会话是否还在运行` });
      return;
    }
    this.failed(`${reason}；会话没能启动`);
  }
}

/** 模拟键入：终端里回车是 CR，所以把换行统一成 CR，末尾补一个回车把这一行发出去。 */
function toKeystrokes(text: string): string {
  const normalized = text.replaceAll('\n', '\r');
  return normalized.endsWith('\r') ? normalized : `${normalized}\r`;
}

/** 主进程此刻的环境，去掉值为空的项。 */
function currentEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
