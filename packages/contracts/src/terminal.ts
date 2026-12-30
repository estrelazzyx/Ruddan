/**
 * 终端会话在线上的形状（FR-TRM-01、03、05、06、07）。
 *
 * 一个线程名下有两类终端，分开存、分开读：
 * - 智能体终端：智能体跑在里面的那一个，一个线程最多一个。它的输入走 thread.send / terminal.input。
 * - 用户终端：用户自己开的，一个线程可以有多个。输入走 terminal.write。
 * 伪终端全部跑在一个独立于服务进程的宿主里，服务进程重启之后终端还在（FR-TRM-07）。
 *
 * 原始终端输出走独立通道（protocol.ts 的 TerminalFrame），不进事件流（§7.5）。
 * 这里只放可以发给客户端的字段。
 */

export type TerminalKind = 'agent' | 'user';

/**
 * 怎么结束的。exited：宿主报了退出，退出码和信号可信；
 * lost：服务进程不在的那段时间里宿主也没了，无从得知，不猜（DP-10）。
 */
export type TerminalEndReason = 'exited' | 'lost';

/** 一个终端会话在服务端留下的记录。 */
export interface TerminalRecord {
  id: string;
  kind: TerminalKind;
  threadId: string;
  pid: number | null;
  cwd: string;
  command: string[];
  cols: number;
  rows: number;
  createdAt: number;
  /** 结束的时间；还活着时为 null。 */
  endedAt: number | null;
  /** 宿主报了退出才有值；lost 时为 null。 */
  exitCode: number | null;
  exitSignal: number | null;
  endReason: TerminalEndReason | null;
}

/** 现在终端的前台是谁（FR-TRM-06）。 */
export type ForegroundKind = 'shell' | 'agent' | 'other' | 'unknown';

/**
 * 前台的状态。它只是某一刻的观测值，不是持续跟踪的结果：
 * ageMs 是这份样本距今多久；样本太旧或没有样本时 kind 为 unknown，界面不得据此下结论。
 * 判断“是不是智能体”用的是登记过的提供方的程序名，不认厂商（DP-3）。
 */
export interface ForegroundState {
  kind: ForegroundKind;
  /** 前台进程组的编号和程序名；不知道时为 null。 */
  pgid: number | null;
  name: string | null;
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

/** 终端当前的滚屏：最近的一段原始字节（base64）。进程结束后用户终端的滚屏即失效。 */
export interface TerminalScrollback {
  dataBase64: string;
  seq: number;
  truncated: boolean;
}

export interface TerminalState {
  record: TerminalRecord;
  /** 手头最新的一份前台样本算出来的结果，不向宿主重新采样。要最新的用 terminal.foreground。 */
  foreground: ForegroundState;
}

/** 一个线程名下的终端，按种类分开给。 */
export interface ThreadTerminals {
  agent: TerminalState | null;
  users: TerminalState[];
}

/**
 * 用户终端的一帧输出（FR-TRM-06）。发上线时包成 `{ method: 'terminal.frame', params }`，不落库。
 * 智能体终端的输出走 `{ method: 'output' }` 通知，不走这一条；它前台是谁用 terminal.list 或 terminal.foreground 查。
 */
export interface TerminalFrame {
  terminalId: string;
  threadId: string;
  seq: number;
  at: number;
  dataBase64: string;
  /** 这一帧输出时前台是谁；没有样本时为 null。 */
  foreground: ForegroundState | null;
}
