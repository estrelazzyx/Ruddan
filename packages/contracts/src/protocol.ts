/**
 * 线协议（DP-2、§8.2、§8.6）：HTTP 与 WebSocket 上的 JSON-RPC 风格消息。
 *
 * 规则：连接时交换能力集；客户端不得假设服务端与自己同版本；每个方法声明所需作用域；
 * 订阅事件带游标。
 */
import type { ServerNotification } from './events.ts';
import type { Scope } from './scopes.ts';
import type { TerminalFrame } from './terminal.ts';

export const PROTOCOL_VERSION = 1;

/** 客户端发来的请求。id 由客户端生成，在一条连接内唯一；响应用同一个 id 对上。 */
export interface RpcRequest {
  id: number;
  method: string;
  params?: unknown;
}

/**
 * 错误码。内核自己的那一部分列在前面；鉴权包的错误码（invalid_code、code_expired、
 * too_many_attempts、session_revoked 等）原样透出，所以类型对字符串开放。
 */
export type RpcErrorCode =
  /** 这一帧不是合法的请求。 */
  | 'invalid_request'
  | 'invalid_params'
  | 'method_not_found'
  | 'not_found'
  | 'no_session'
  | 'conflict'
  /** 作用域不够（FR-RMT-06）。 */
  | 'permission_denied'
  /** 远程连接还没有完成握手，或握手失败。 */
  | 'unauthorized'
  /** 需要用户二次确认。data 里带 confirmToken 与给用户看的说明；带上它重发才生效。 */
  | 'confirmation_required'
  | 'unsupported'
  /** 方法在契约里，但这个服务端还没接进对应的模块。 */
  | 'not_implemented'
  | 'unavailable'
  | 'internal'
  | (string & {});

export interface RpcErrorBody {
  code: RpcErrorCode;
  message: string;
  /** 附加信息，例如 confirmation_required 时的确认凭据。永不包含令牌与密钥。 */
  data?: unknown;
}

export type RpcResponse = { id: number; result: unknown } | { id: number; error: RpcErrorBody };

/**
 * 原始命令输出的一个片段。走独立通道，不落进事件表（§7.5）。
 * seq 是这条线程自己的输出序号，与事件序号无关；进程结束后缓冲区即失效。
 */
export interface OutputChunk {
  threadId: string;
  seq: number;
  at: number;
  dataBase64: string;
}

/**
 * 连接建立后服务端立刻发出的第一条消息：这台服务端会什么、这条连接能做什么。
 * 客户端先看它，再决定调用哪些方法。
 */
export interface ServerHello {
  protocol: number;
  version: string;
  environmentId: string;
  name: string;
  /** 这条连接持有的作用域。本机连接是全部；远程连接来自它握手时用的会话。 */
  scopes: Scope[];
  /** 远程连接握手用的会话；本机连接为 null。 */
  sessionId: string | null;
  /** 这个服务端真正实现了的方法。其余的要么不在契约里，要么调用会得到 not_implemented。 */
  implemented: string[];
}

/** 服务端主动推送。 */
export type RpcNotification =
  | { method: 'hello'; params: ServerHello }
  | { method: 'event'; params: ServerNotification }
  /** 智能体终端的输出片段。 */
  | { method: 'output'; params: OutputChunk }
  /** 用户终端的输出片段，带当时采到的前台样本（FR-TRM-06）。 */
  | { method: 'terminal.ended'; params: { threadId: string; terminalId: string; exitCode: number | null } }
  | { method: 'terminal.frame'; params: TerminalFrame };

/** 服务端主动关闭 WebSocket 时用的关闭码（4000 到 4999 留给应用自己定义）。 */
export const CLOSE_CODES = {
  /** 握手失败、超时，或未鉴权的连接试图调用白名单之外的方法。 */
  UNAUTHORIZED: 4001,
  /** 会话或设备被吊销。验收是 5 秒内断开（FR-RMT-09）。 */
  REVOKED: 4003,
  /** 作用域变了。断开让客户端带着新作用域重新握手。 */
  SCOPES_CHANGED: 4004,
  SERVER_SHUTDOWN: 4005,
} as const;

/** 远程调用失败。message 里永远不含令牌、配对码与密钥。 */
export class RpcError extends Error {
  readonly code: string;
  readonly data: unknown;

  constructor(code: string, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}
