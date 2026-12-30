/**
 * 终端宿主的线协议：一行一条 JSON 帧，跑在数据目录里的 Unix 套接字上。
 * 主进程和宿主是两个各自升级的进程，所以第一版就带版本握手，双方都容忍不认识的帧（DP-14）。
 *
 * 鉴权用挑战—应答：令牌只存在数据目录的文件里，双方都读它，但从不在线上发送（FR-PRV-16）。
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const PROTOCOL_MIN = 1;
export const PROTOCOL_MAX = 1;
export const HOST_NAME = 'marina-terminal-host';

/** 一行最多这么多字节。请求帧都很小；输出按块切分，正常远用不到这个上限。 */
export const MAX_LINE_BYTES = 2 * 1024 * 1024;

export type TerminalSessionKind = 'agent' | 'user';

export interface ProtocolRange {
  min: number;
  max: number;
}

export interface ForegroundSample {
  /** 前台进程组的编号。 */
  pgid: number;
  /** 这个进程组的领头进程叫什么。只取程序名，不带路径和参数。取不到时为 '?'。 */
  name: string;
  /** 采样时刻。它只是某一刻的观测值，不是持续跟踪的结果，用的一方自己判断新旧。 */
  sampledAt: number;
}

export interface HostSessionInfo {
  id: string;
  kind: TerminalSessionKind;
  threadId: string;
  pid: number | null;
  cwd: string;
  command: string[];
  cols: number;
  rows: number;
  createdAt: number;
  /** 已经产生的最后一帧的序号；还没有输出时为 0。 */
  lastSeq: number;
  alive: boolean;
  exitCode?: number;
  signal?: number | null;
  exitedAt?: number;
}

export interface HostFrameRecord {
  seq: number;
  dataBase64: string;
  foreground: ForegroundSample | null;
  at: number;
}

/** 新建一个会话需要的信息。环境变量只在新建时传一次，宿主用完即弃，不留存。 */
export interface HostSessionSpec {
  id: string;
  kind: TerminalSessionKind;
  threadId: string;
  command: string[];
  cwd: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
}

export type HostErrorCode =
  | 'bad-proof'
  | 'protocol-unsupported'
  | 'not-handshaken'
  | 'bad-frame'
  | 'bad-params'
  | 'unknown-request'
  | 'not-found'
  | 'session-exists'
  | 'stream-exists'
  | 'spawn-failed';

interface RequestBase {
  /** 请求都带编号，应答按编号对上；通知不带。 */
  id: number;
}

/**
 * 接上一个已有的会话时从哪里开始补发。
 * 'acked'：同一个主进程断了再连，从它确认记下的最后一帧之后接着来，不重复也不遗漏。
 * 'buffered'：刚起来的主进程对画面一无所知（上个主进程留下的内存缓冲已经没了），把宿主还留着的输出从头补一遍。
 */
export type EnsureReplay = 'acked' | 'buffered';

/** 主进程发给宿主的帧。 */
export type ClientFrame =
  | (RequestBase & {
      t: 'hello';
      protocol: ProtocolRange;
      /** 主进程出的题。双方各自用令牌对它作答，谁也不把令牌本身发出去。 */
      challenge: string;
      /** 主进程的答卷。 */
      proof: string;
      client: { name: string; version: string };
    })
  /** 新建会话。已经有同名的活会话时失败。 */
  | (RequestBase & { t: 'open'; streamId: string; spec: HostSessionSpec })
  /** 有同名的活会话就接上去，没有才新建。主进程重启后靠它找回原来的终端。 */
  | (RequestBase & {
      t: 'ensure';
      streamId: string;
      spec: HostSessionSpec;
      /** 接上去以后从哪里开始补发，见 EnsureReplay。 */
      replay: EnsureReplay;
    })
  | (RequestBase & { t: 'attach'; streamId: string; sessionId: string; fromSeq?: number })
  | { t: 'detach'; streamId: string }
  | { t: 'write'; sessionId: string; dataBase64: string }
  | { t: 'resize'; sessionId: string; cols: number; rows: number }
  | { t: 'kill'; sessionId: string }
  /** 主进程已经把截至这个序号的输出记下来了。宿主用它决定重连时从哪里补发。 */
  | { t: 'ack'; sessionId: string; seq: number }
  | (RequestBase & { t: 'list' })
  | (RequestBase & { t: 'foreground'; sessionId: string })
  | (RequestBase & { t: 'shutdown-if-idle' })
  | (RequestBase & { t: 'shutdown' });

/** 宿主发给主进程的帧。 */
export type HostFrame =
  | (RequestBase & {
      t: 'welcome';
      protocol: number;
      host: { name: string; version: string; pid: number };
      /** 宿主的答卷。 */
      proof: string;
      sessions: HostSessionInfo[];
    })
  | (RequestBase & {
      t: 'rejected';
      reason: 'bad-proof' | 'protocol-unsupported';
      hostProtocol: ProtocolRange;
    })
  | (RequestBase & {
      t: 'attached';
      session: HostSessionInfo;
      /** 这次是新建的会话，还是接上了已有的。 */
      created: boolean;
      replay: HostFrameRecord[];
      /** 想补的那一段已经被挤掉时，这里是被挤掉的帧数。 */
      dropped: number;
    })
  /** 输出帧。每帧都带当时采到的前台进程组（FR-TRM-06）。 */
  | {
      t: 'frame';
      streamId: string;
      sessionId: string;
      seq: number;
      dataBase64: string;
      foreground: ForegroundSample | null;
      at: number;
    }
  /** 会话结束了。发给所有已握手的连接，不管它有没有订阅，这样主进程重启后能把账对上。 */
  | { t: 'exit'; sessionId: string; exitCode: number; signal: number | null; at: number }
  | (RequestBase & { t: 'sessions'; sessions: HostSessionInfo[] })
  | (RequestBase & { t: 'idle-result'; released: boolean })
  | (RequestBase & { t: 'foreground'; sessionId: string; foreground: ForegroundSample | null })
  | (RequestBase & { t: 'ok' })
  | { t: 'error'; id: number | null; code: HostErrorCode; message: string };

/** 解析之后、逐字段校验之前的帧。线上的东西一律先当未知数据看。 */
export interface RawFrame {
  t: string;
  id: number | null;
  [key: string]: unknown;
}

/** 取双方都支持的最高版本；没有交集时返回 null。 */
export function negotiateProtocol(client: ProtocolRange, host: ProtocolRange): number | null {
  if (!isRange(client) || !isRange(host)) return null;
  const version = Math.min(client.max, host.max);
  return version >= Math.max(client.min, host.min) ? version : null;
}

/** 主进程出一道题。 */
export function newChallenge(): string {
  return randomBytes(32).toString('hex');
}

/** 双方共用的一道题：主进程出题，各自用令牌作答，角色不同答案就不同。 */
export function proveToken(token: string, role: 'client' | 'host', challenge: string): string {
  return createHmac('sha256', token).update(`${role}:${challenge}`).digest('hex');
}

/** 比对两份答卷。长度不同直接判否，比较不因前面的字符不同而提前返回。 */
export function proofMatches(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(actual, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function encodeFrame(frame: ClientFrame | HostFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

/** 只认外壳：必须是一个带字符串类型标记的对象。字段内容在各字段被用到时再校验。 */
export function parseFrame(line: string): RawFrame | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.t !== 'string') return null;
  const id = typeof record.id === 'number' && Number.isInteger(record.id) && record.id > 0 ? record.id : null;
  return { ...record, t: record.t, id };
}

export class FrameError extends Error {
  readonly code: HostErrorCode;

  constructor(code: HostErrorCode, message: string) {
    super(message);
    this.name = 'FrameError';
    this.code = code;
  }
}

function isRange(value: ProtocolRange): boolean {
  return Number.isInteger(value.min) && Number.isInteger(value.max) && value.min >= 1 && value.min <= value.max;
}

function fail(key: string, expected: string): never {
  throw new FrameError('bad-params', `帧里的 ${key} 应该是${expected}`);
}

/** 按需读取帧里的字段。类型不对就抛 bad-params，由调用方回给对端。 */
export const field = {
  string(frame: Record<string, unknown>, key: string): string {
    const value = frame[key];
    return typeof value === 'string' ? value : fail(key, '字符串');
  },
  int(frame: Record<string, unknown>, key: string): number {
    const value = frame[key];
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fail(key, '非负整数');
  },
  optionalInt(frame: Record<string, unknown>, key: string): number | undefined {
    return frame[key] === undefined ? undefined : field.int(frame, key);
  },
  /** 任意整数，负数也算，比如退出码。 */
  anyInt(frame: Record<string, unknown>, key: string): number {
    const value = frame[key];
    return typeof value === 'number' && Number.isInteger(value) ? value : fail(key, '整数');
  },
  stringArray(frame: Record<string, unknown>, key: string): string[] {
    const value = frame[key];
    return Array.isArray(value) && value.every((item) => typeof item === 'string')
      ? (value as string[])
      : fail(key, '字符串数组');
  },
  strings(frame: Record<string, unknown>, key: string): Record<string, string> {
    const value = frame[key];
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail(key, '对象');
    const record: Record<string, string> = {};
    for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof item !== 'string') return fail(key, '值都是字符串的对象');
      record[name] = item;
    }
    return record;
  },
  sample(frame: Record<string, unknown>, key: string): ForegroundSample | null {
    const value = frame[key];
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object' || Array.isArray(value)) return fail(key, '前台进程组样本');
    const record = value as Record<string, unknown>;
    const pgid = record.pgid;
    const name = record.name;
    const sampledAt = record.sampledAt;
    if (typeof pgid !== 'number' || typeof name !== 'string' || typeof sampledAt !== 'number') {
      return fail(key, '前台进程组样本');
    }
    return { pgid, name, sampledAt };
  },
};

/** 从一帧里还原会话信息。 */
export function readSessionInfo(frame: Record<string, unknown>, key: string): HostSessionInfo {
  const value = frame[key];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail(key, '会话信息');
  const raw = { ...value } as Record<string, unknown>;
  const kind = raw.kind;
  const pid = raw.pid;
  if (typeof kind !== 'string' || (kind !== 'agent' && kind !== 'user')) return fail(key, '会话种类');
  const info: HostSessionInfo = {
    id: field.string(raw, 'id'),
    kind,
    threadId: field.string(raw, 'threadId'),
    pid: typeof pid === 'number' ? pid : null,
    cwd: field.string(raw, 'cwd'),
    command: field.stringArray(raw, 'command'),
    cols: field.int(raw, 'cols'),
    rows: field.int(raw, 'rows'),
    createdAt: field.int(raw, 'createdAt'),
    lastSeq: field.int(raw, 'lastSeq'),
    alive: raw.alive === true,
  };
  const exitCode = raw.exitCode;
  const signal = raw.signal;
  const exitedAt = raw.exitedAt;
  if (typeof exitCode === 'number') info.exitCode = exitCode;
  if (typeof signal === 'number' || signal === null) info.signal = signal;
  if (typeof exitedAt === 'number') info.exitedAt = exitedAt;
  return info;
}
