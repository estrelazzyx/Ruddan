import type { ForegroundSample, TerminalHostClient } from '@marina/terminal-host';

/**
 * 终端这一块在服务端这一侧的类型。
 *
 * 两个来源的终端都在这里记账（FR-TRM-03）：
 * - 智能体终端：一个线程一个，由宿主版 PTY 驱动在宿主里建，线程的会话就跑在里面；
 * - 用户终端：用户在线程的工作目录里打开的 shell，一个线程可以开多个。
 * 两者存在同一张表里、靠 kind 区分，读取入口各走各的，谁也不会读到对方那一边。
 */

/** 服务端需要终端宿主做到的事。@marina/terminal-host 的客户端满足它；测试里换成桩。 */
export type TerminalHostPort = Pick<
  TerminalHostClient,
  'list' | 'open' | 'attach' | 'write' | 'resize' | 'kill' | 'foreground' | 'onSessionExit'
>;

export type TerminalKind = 'agent' | 'user';

/**
 * 怎么结束的。exited：宿主报了退出，退出码和信号可信；
 * lost：主进程不在的那段时间里宿主也没了（或者会话的记录被宿主清掉了），无从得知，不猜。
 */
export type TerminalEndReason = 'exited' | 'lost';

/** 一个终端会话在服务端留下的记录。 */
export interface TerminalRecord {
  /** 宿主里的会话 id。智能体终端固定是 `agent:<线程 id>`，用户终端是随机生成的。 */
  id: string;
  kind: TerminalKind;
  threadId: string;
  pid: number | null;
  cwd: string;
  command: string[];
  cols: number;
  rows: number;
  createdAt: number;
  /** 结束的时间。还活着时为 null。 */
  endedAt: number | null;
  exitCode: number | null;
  exitSignal: number | null;
  endReason: TerminalEndReason | null;
}

/** 现在终端的前台是谁（FR-TRM-06）。 */
export type ForegroundKind = 'shell' | 'agent' | 'other' | 'unknown';

export interface ForegroundState {
  kind: ForegroundKind;
  /** 前台进程组的编号和程序名。不知道时为 null。 */
  pgid: number | null;
  name: string | null;
  /** 这份样本距今多久。没有样本时为 null。 */
  ageMs: number | null;
}

export interface ListeningPort {
  port: number;
  /** 监听地址。'*' 表示所有网卡。 */
  host: string;
  pid: number;
  processName: string;
  /** 可以直接点开的预览地址。看不出对方说的是不是 http，一律按 http 给。 */
  url: string;
  /** 监听在所有网卡上，同一网络里的别的机器也能访问。 */
  allInterfaces: boolean;
}

export interface SessionPorts {
  sessionId: string;
  ports: ListeningPort[];
  /** 查不了时说明原因；查到了为 null。宁可说“查不到”，也不给一份不完整的清单冒充全部。 */
  unavailable: string | null;
}

/** 服务端转给订阅者的终端帧。比宿主的输出帧多带了会话归属。 */
export interface TerminalFrame {
  terminalId: string;
  threadId: string;
  kind: TerminalKind;
  seq: number;
  data: Uint8Array;
  foreground: ForegroundSample | null;
  at: number;
}

export interface TerminalScrollback {
  dataBase64: string;
  seq: number;
  truncated: boolean;
}

/** 一个线程名下的终端，按种类分开给。 */
export interface ThreadTerminals {
  agent: TerminalState | null;
  users: TerminalState[];
}

export interface TerminalState {
  record: TerminalRecord;
  /** 手头最新的一份前台样本算出来的结果，不向宿主重新采样。 */
  foreground: ForegroundState;
}
