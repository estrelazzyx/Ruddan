/**
 * ACP（Agent Client Protocol）的线格式：一行一条 JSON-RPC 2.0，走标准输入输出。智能体是服务端，Ruddan 是客户端。
 * 这里只有纯函数：切行、编解码、把协议消息翻译成 Ruddan 的东西，方便拿录制的消息直接测。
 * 形状照协议第 1 版（部署最广）和第 2 版草案（标杆仓库当前的实现），两种版本说法不一的地方两个都认。
 * 这里的夹具是自己照协议文档手写的脚本，不是从真实提供方录的。
 * 凡是文档没写死的地方都标了「近似，待用真实提供方录制替换」。
 */

import type { PermissionRequestKind, ProviderEvent } from '@marina/provider-core';

// ---------- 切行与编解码 ----------

/** 把输出流按行切开。一行就是一条消息；单行超过上限，说明对端不是在说这个协议，或者出了故障。 */
export class LineSplitter {
  private readonly maxBytes: number;
  private buffer = '';

  constructor(maxBytes = 16 * 1024 * 1024) {
    this.maxBytes = maxBytes;
  }

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines: string[] = [];
    let start = 0;
    let index = this.buffer.indexOf('\n', start);
    while (index !== -1) {
      lines.push(this.buffer.slice(start, index));
      start = index + 1;
      index = this.buffer.indexOf('\n', start);
    }
    this.buffer = this.buffer.slice(start);
    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxBytes) {
      this.buffer = '';
      throw new Error(`提供方发来的一行超过 ${this.maxBytes} 字节，不像是一条 ACP 消息`);
    }
    return lines;
  }

  /** 流结束时缓冲区里剩下的最后一行（没有换行结尾）。没有就返回 null。 */
  flush(): string | null {
    if (this.buffer === '') return null;
    const rest = this.buffer;
    this.buffer = '';
    return rest;
  }
}

export type JsonRpcId = string | number;

export interface RpcRequest {
  /** 有标识的是请求（要回应答），没有的是通知。 */
  id?: JsonRpcId;
  method: string;
  params: unknown;
}

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface RpcResponse {
  id: JsonRpcId;
  result?: unknown;
  error?: RpcError;
}

export type RpcMessage = RpcRequest | RpcResponse;

export const isResponse = (message: RpcMessage): message is RpcResponse => !('method' in message);

const objectOf = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

const idOf = (value: unknown): JsonRpcId | undefined => (typeof value === 'string' || typeof value === 'number' ? value : undefined);

function errorOf(value: unknown): RpcError {
  const record = objectOf(value);
  const message = text(record?.message);
  const code = record?.code;
  return typeof code === 'number'
    ? { code, message: message ?? '' }
    : { code: -32603, message: message ?? '提供方发来一条看不懂的错误应答' };
}

/** 解析一行。空行、不是 JSON 的、不是 JSON-RPC 消息的，都返回 null。 */
export function parseLine(line: string): RpcMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const message = objectOf(value);
  if (message === null) return null;
  if (typeof message.method === 'string') {
    return { id: idOf(message.id), method: message.method, params: message.params };
  }
  if ('result' in message || 'error' in message) {
    // 没有标识（或标识为 null）的应答对不上任何请求。
    const id = idOf(message.id);
    if (id === undefined) return null;
    return 'error' in message ? { id, error: errorOf(message.error) } : { id, result: message.result };
  }
  return null;
}

/** 提供方用 JSON-RPC 错误回绝了一个请求。 */
export class ProviderRpcError extends Error {
  readonly code: number;
  readonly method: string;

  constructor(method: string, error: RpcError) {
    super(describeRpcError(method, error));
    this.name = 'ProviderRpcError';
    this.code = error.code;
    this.method = method;
  }
}

export function describeRpcError(method: string, error: RpcError): string {
  const message = text(error.message) ?? '没有说明原因';
  return `提供方拒绝了 ${method}：${message}（错误码 ${error.code}）`;
}

const line = (message: Record<string, unknown>): string => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;

export interface ClientInfo {
  name: string;
  version: string;
}

/**
 * 两个版本在标准输出上用的都是 clientInfo 与 clientCapabilities（近似：第 2 版草案的类型里改叫 info 与 capabilities，
 * 但标杆仓库的运行时发的仍是前一种写法，这里跟运行时保持一致）。
 * Ruddan 不提供读文件、写文件和终端的能力，所以能力一项声明为空。
 */
export function buildInitialize(id: number, version: 1 | 2, client: ClientInfo): string {
  return line({ id, method: 'initialize', params: { protocolVersion: version, clientInfo: client, clientCapabilities: {} } });
}

/** Ruddan 不用 MCP 给智能体喂工具，但第 1 版的这个字段是必填的。 */
const NO_MCP = [] as const;

export function buildSessionNew(id: number, cwd: string): string {
  return line({ id, method: 'session/new', params: { cwd, mcpServers: NO_MCP } });
}

/** 第 1 版：按标识加载智能体自己存下来的会话，要求它在握手里声明过 loadSession。 */
export function buildSessionLoad(id: number, sessionId: string, cwd: string): string {
  return line({ id, method: 'session/load', params: { sessionId, cwd, mcpServers: NO_MCP } });
}

/** 第 2 版：按标识恢复会话。 */
export function buildSessionResume(id: number, sessionId: string, cwd: string): string {
  return line({ id, method: 'session/resume', params: { sessionId, cwd, mcpServers: NO_MCP } });
}

export function buildPrompt(id: number, sessionId: string, text: string): string {
  return line({ id, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text }] } });
}

export function buildCancel(sessionId: string): string {
  return line({ method: 'session/cancel', params: { sessionId } });
}

/** 会话用完了。它是通知，不等回应。 */
export function buildClose(sessionId: string): string {
  return line({ method: 'session/close', params: { sessionId } });
}

/** optionId 为 null 表示“已取消”：提供方没有给出可拒绝的选项，或者这条请求 Ruddan 没法交给人。 */
export function buildPermissionResponse(id: JsonRpcId, optionId: string | null): string {
  const outcome = optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId };
  return line({ id, result: { outcome } });
}

export function buildElicitationResponse(id: JsonRpcId, action: 'accept' | 'decline' | 'cancel', content?: Record<string, unknown>): string {
  return line({ id, result: content === undefined ? { action } : { action, content } });
}

/** 智能体调了一个 Ruddan 没有的方法。如实回绝，免得它一直等（DP-3）。 */
export function buildMethodNotFound(id: JsonRpcId, method: string): string {
  return line({ id, error: { code: -32601, message: `Method not found: ${method}` } });
}

export function buildAck(id: JsonRpcId): string {
  return line({ id, result: {} });
}

// ---------- 握手 ----------

export interface Handshake {
  protocolVersion: 1 | 2;
  agentName: string | null;
  agentVersion: string | null;
  /** 智能体声明了能按标识加载旧会话（第 1 版的 loadSession）。第 2 版的 session/resume 不需要声明。 */
  canLoadSession: boolean;
}

/** 读 initialize 的应答。第 1 版是 agentInfo 与 agentCapabilities，第 2 版是 info 与 capabilities，两个都认。 */
export function handshakeOf(result: unknown): Handshake {
  const value = objectOf(result);
  // 版本以智能体回的为准：它只支持第 1 版时会回 1。没回就按第 1 版（任何会说 ACP 的程序都认它）。
  const protocolVersion: 1 | 2 = typeof value?.protocolVersion === 'number' && value.protocolVersion >= 2 ? 2 : 1;
  const info = objectOf(value?.agentInfo) ?? objectOf(value?.info);
  const capabilities = objectOf(value?.agentCapabilities) ?? objectOf(value?.capabilities);
  const load = capabilities?.loadSession;
  return {
    protocolVersion,
    agentName: text(info?.name),
    agentVersion: text(info?.version),
    canLoadSession: load === true || (typeof load === 'object' && load !== null),
  };
}

// ---------- 回合与输出 ----------

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

const tokenCount = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

/** 用量在协议里是可选的：智能体不给就不报，不估。 */
export function usageOf(value: unknown): Usage | null {
  const record = objectOf(value);
  const input = tokenCount(record?.inputTokens);
  const output = tokenCount(record?.outputTokens);
  if (input === null && output === null) return null;
  return { inputTokens: input ?? 0, outputTokens: output ?? 0 };
}

export type TurnReason = 'completed' | 'interrupted' | 'error';

/** 把提供方说的停止原因翻译成回合结束的原因。认不出的原因如实报错，不当作做完。 */
export function stopReasonOf(stopReason: unknown): { reason: TurnReason; message?: string } {
  if (stopReason === 'cancelled') return { reason: 'interrupted' };
  // refusal 是智能体明确表示不做：这一轮正常收尾，原因写在它自己的话里。
  if (stopReason === undefined || stopReason === null || stopReason === 'end_turn' || stopReason === 'refusal') return { reason: 'completed' };
  const shown = typeof stopReason === 'string' && stopReason !== '' ? stopReason : (JSON.stringify(stopReason) ?? '未知');
  return { reason: 'error', message: `智能体停在这一轮中间：${shown}` };
}

/** 近似：ACP 没有限流错误的标准编号，只能看错误说明里有没有这几句话。认不出时不报限流。 */
const RATE_LIMITED = /rate[\s_-]?limit|too many requests|quota|usage limit|\b429\b/i;

export const looksRateLimited = (message: string): boolean => RATE_LIMITED.test(message);

export type TurnSignal =
  | { kind: 'event'; event: ProviderEvent }
  /** 第 2 版用“状态变成空闲”表示这一轮结束了，可能带停止原因与用量。 */
  | { kind: 'turn-end'; stopReason: unknown; usage: Usage | null }
  | { kind: 'ignore' };

const TOOL_LABEL: Record<string, string> = {
  read: '读取文件',
  edit: '修改文件',
  delete: '删除文件',
  move: '移动文件',
  search: '搜索',
  execute: '执行命令',
  think: '思考',
  fetch: '抓取网页',
  switch_mode: '切换模式',
  other: '其他操作',
};

const LIMITS = { options: 32, optionId: 256, label: 1024, args: 32, arg: 4096, paths: 128, path: 4096 } as const;

const clean = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0') ? value : null;

/** 一串短文本。任何一项不合法就整串不要，交给权限模块的必须是干净的。 */
function cleanList(items: readonly unknown[], maxItems: number, maxLength: number): string[] | null {
  if (items.length === 0 || items.length > maxItems) return null;
  const out: string[] = [];
  for (const item of items) {
    const value = clean(item, maxLength);
    if (value === null) return null;
    out.push(value);
  }
  return out;
}

/** 要执行的命令。各家的写法不一：字符串、字符串数组，或者套一层的 command。原样带上，不拆词、不解读。 */
function commandOf(raw: unknown): string[] | null {
  if (typeof raw === 'string') return cleanList([raw], LIMITS.args, LIMITS.arg);
  if (Array.isArray(raw)) return cleanList(raw, LIMITS.args, LIMITS.arg);
  const nested = objectOf(raw)?.command;
  if (typeof nested === 'string') return cleanList([nested], LIMITS.args, LIMITS.arg);
  if (Array.isArray(nested)) return cleanList(nested, LIMITS.args, LIMITS.arg);
  return null;
}

/** 这次工具调用涉及的文件。 */
function pathsOf(call: Record<string, unknown>): string[] | null {
  const out: string[] = [];
  const locations = call.locations;
  if (Array.isArray(locations)) {
    for (const location of locations) {
      const path = text(objectOf(location)?.path);
      if (path !== null) out.push(path);
    }
  }
  const raw = objectOf(call.rawInput);
  if (out.length === 0 && raw !== null) {
    for (const key of ['path', 'filePath', 'file_path']) {
      const path = text(raw[key]);
      if (path !== null) {
        out.push(path);
        break;
      }
    }
  }
  const content = call.content;
  if (out.length === 0 && Array.isArray(content)) {
    for (const item of content) {
      const block = objectOf(item);
      const path = block?.type === 'diff' ? text(block.path) : null;
      if (path !== null) out.push(path);
    }
  }
  return cleanList(out, LIMITS.paths, LIMITS.path);
}

/** 工具调用在活动区里的一句话。先用提供方给的标题；没给就照它的内容说。 */
export function describeToolCall(call: Record<string, unknown>): string {
  const title = text(call.title);
  if (title !== null) return title;
  const command = commandOf(call.rawInput);
  if (command !== null) return command.join(' ');
  const paths = pathsOf(call);
  if (paths !== null) return paths.join(' ');
  const kind = text(call.kind);
  return kind === null ? '未说明的操作' : (TOOL_LABEL[kind] ?? `工具调用（${kind}）`);
}

/** 工具参数的预览。只放一段短的 JSON，原始内容走提供方自己的日志。 */
function previewOf(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const shown = typeof raw === 'string' ? raw : JSON.stringify(raw);
  if (shown === undefined) return null;
  return shown.length <= 2000 ? shown : `${shown.slice(0, 2000)}…`;
}

let unnamedCalls = 0;

/** 翻译一条 session/update。认不出的更新不往前传，也不解读。 */
export function updateOf(params: unknown): TurnSignal {
  const update = objectOf(objectOf(params)?.update);
  if (update === null) return { kind: 'ignore' };
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const content = objectOf(update.content);
      if (content?.type !== 'text') return { kind: 'ignore' };
      const chunk = text(content.text);
      return chunk === null ? { kind: 'ignore' } : { kind: 'event', event: { type: 'text.delta', text: chunk } };
    }
    case 'tool_call': {
      const callId = text(update.toolCallId);
      unnamedCalls += 1;
      return {
        kind: 'event',
        event: {
          type: 'tool.call',
          callId: callId ?? `call-${unnamedCalls}`,
          name: text(update.name) ?? text(update.kind) ?? 'tool',
          summary: describeToolCall(update),
          input: previewOf(update.rawInput),
        },
      };
    }
    case 'tool_call_update': {
      // 进行中的更新不往前传；完成与失败落成 tool.result。
      if (update.status !== 'completed' && update.status !== 'failed') return { kind: 'ignore' };
      const callId = text(update.toolCallId);
      if (callId === null) return { kind: 'ignore' };
      return {
        kind: 'event',
        event: {
          type: 'tool.result',
          callId,
          ok: update.status === 'completed',
          summary: describeToolCall(update),
          outputPreview: previewOf(update.rawOutput),
        },
      };
    }
    case 'state_update':
      // 第 2 版才有：状态变成空闲表示这一轮结束了，可能带停止原因与用量。
      if (update.state === 'idle') return { kind: 'turn-end', stopReason: update.stopReason, usage: usageOf(update.usage) };
      return { kind: 'ignore' };
    default:
      // 思考过程、用户消息回显、计划、模式与命令列表的变化等：契约里没有对应的事件。
      return { kind: 'ignore' };
  }
}

// ---------- 权限请求 ----------

export type PermissionKind = PermissionRequestKind;

/**
 * 删除、移动也算改文件，但按“其他”处理：自动接受编辑只放行修改，删除与移动照样问人，宁可多问。
 */
const TOOL_KIND: Record<string, PermissionKind> = { execute: 'command', edit: 'fileEdit' };

const kindOf = (kind: unknown): PermissionKind => (typeof kind === 'string' ? (TOOL_KIND[kind] ?? 'other') : 'other');

const outcomeOf = (kind: unknown): 'allow' | 'deny' | null =>
  kind === 'allow_once' || kind === 'allow_always' ? 'allow' : kind === 'reject_once' || kind === 'reject_always' ? 'deny' : null;

export interface PermissionAsk {
  /** 交给 Ruddan 的请求标识：工具调用标识转成的字符串。 */
  requestId: string;
  summary: string;
  /** 提供方给出的选项与标签，原样透传（FR-PRM-03）。 */
  options: { id: string; label: string }[];
  kind: PermissionKind;
  command: string[] | null;
  paths: string[] | null;
  /** 每个选项是放行还是拒绝。提供方没说明的选项不在这里，不猜。 */
  optionOutcomes: Record<string, 'allow' | 'deny'>;
  /** 优先“拒绝这一次”，其次“总是拒绝”。一个都没有就是 null。 */
  rejectOptionId: string | null;
}

/** 读一条 session/request_permission。读不出能交给人的样子时返回 null。 */
export function permissionAskOf(params: unknown): PermissionAsk | null {
  const request = objectOf(params);
  const call = objectOf(request?.toolCall);
  const callId = text(call?.toolCallId);
  const given = request?.options;
  if (request === null || call === null || callId === null || !Array.isArray(given) || given.length === 0) return null;
  if (given.length > LIMITS.options) return null;

  const options: { id: string; label: string }[] = [];
  const optionOutcomes: Record<string, 'allow' | 'deny'> = {};
  let rejectOptionId: string | null = null;
  for (const item of given) {
    const option = objectOf(item);
    const id = clean(option?.optionId, LIMITS.optionId);
    const label = clean(option?.name, LIMITS.label);
    if (option === null || id === null || label === null) return null;
    options.push({ id, label });
    const outcome = outcomeOf(option.kind);
    if (outcome === null) continue;
    optionOutcomes[id] = outcome;
    if (outcome === 'deny' && (rejectOptionId === null || option.kind === 'reject_once')) rejectOptionId = id;
  }
  const kind = kindOf(call.kind);
  return {
    requestId: callId,
    summary: describeToolCall(call),
    options,
    kind,
    command: commandOf(call.rawInput),
    paths: pathsOf(call),
    optionOutcomes,
    rejectOptionId,
  };
}

export type PermissionRequestEvent = Extract<ProviderEvent, { type: 'permission.request' }>;

export function permissionEventOf(ask: PermissionAsk): PermissionRequestEvent {
  return {
    type: 'permission.request',
    requestId: ask.requestId,
    summary: ask.summary,
    options: ask.options,
    kind: ask.kind,
    detail: { command: ask.command, paths: ask.paths },
    optionOutcomes: ask.optionOutcomes,
  };
}

// ---------- 提问（elicitation） ----------

export interface ChoiceOption {
  id: string;
  label: string;
}

export type QuestionAsk =
  | {
      mode: 'choice';
      /** 原始的请求标识，答复时原样带回去。 */
      rawId: JsonRpcId;
      field: string;
      text: string;
      options: ChoiceOption[];
      valueType: 'string' | 'boolean';
    }
  | { mode: 'text'; rawId: JsonRpcId; field: string; text: string; valueType: 'string' | 'number' }
  /** Ruddan 的提问卡显示不了的表单：要打开网页，或者一次要好几项。 */
  | { mode: 'unsupported'; rawId: JsonRpcId; text: string; why: string };

/** 认不出的请求名也认：第 1 版前后改过名（近似，待用真实提供方录制替换）。 */
const ELICITATION_METHODS = new Set(['session/request_elicitation', 'session/request_input', 'elicitation/create', 'session/elicitation/create']);

export const isElicitation = (method: string): boolean => ELICITATION_METHODS.has(method);

/**
 * 提问卡只有两种：从几个选项里选一个，或者直接写一句。
 * 所以只接得住“恰好问一项”的表单：枚举的一项变成选项，字符串或数字的一项变成自由输入，布尔的一项变成是与否。
 */
export function questionOf(params: unknown, rawId: JsonRpcId): QuestionAsk {
  const request = objectOf(params);
  const message = text(request?.message) ?? '智能体想向你了解一些情况';
  const unsupported = (why: string): QuestionAsk => ({ mode: 'unsupported', rawId, text: message, why });
  if (request === null || request.mode === 'url') return unsupported('它要 Ruddan 打开一个网页，提问卡做不了这件事');
  const schema = objectOf(request.requestedSchema);
  const properties = objectOf(schema?.properties);
  if (schema === null || properties === null || Object.keys(properties).length === 0) return unsupported('它没有说明想要什么');

  // 只接得住恰好一项的表单：一共只问一项，或者必填的只有一项。
  const names = Object.keys(properties);
  const required = Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === 'string') : [];
  const field = names.length === 1 ? names[0] : required.length === 1 ? required[0] : undefined;
  if (field === undefined || properties[field] === undefined) return unsupported('它一次要好几项，提问卡只能问一项');

  const prop = objectOf(properties[field]) ?? {};
  const choice = choiceOf(prop);
  if (choice !== null) return { mode: 'choice', rawId, field, text: message, options: choice, valueType: 'string' };
  if (prop.type === 'boolean') {
    return {
      mode: 'choice',
      rawId,
      field,
      text: message,
      options: [
        { id: 'true', label: '是' },
        { id: 'false', label: '否' },
      ],
      valueType: 'boolean',
    };
  }
  if (prop.type === 'string') return { mode: 'text', rawId, field, text: message, valueType: 'string' };
  if (prop.type === 'number' || prop.type === 'integer') return { mode: 'text', rawId, field, text: message, valueType: 'number' };
  return unsupported('它要的东西提问卡显示不了');
}

/** 枚举用值本身当选项；oneOf 里每一项的 const 是值、title 是给人看的名字。 */
function choiceOf(prop: Record<string, unknown>): ChoiceOption[] | null {
  let variants: { id: unknown; label: unknown }[];
  if (Array.isArray(prop.enum)) variants = prop.enum.map((id) => ({ id, label: id }));
  else if (Array.isArray(prop.oneOf)) {
    variants = prop.oneOf.map((item) => {
      const variant = objectOf(item);
      return { id: variant?.const, label: variant?.title ?? variant?.const };
    });
  } else return null;
  if (variants.length === 0 || variants.length > LIMITS.options) return null;
  const options: ChoiceOption[] = [];
  for (const variant of variants) {
    const id = clean(variant.id, LIMITS.optionId);
    if (id === null) return null;
    options.push({ id, label: clean(variant.label, LIMITS.label) ?? id });
  }
  return options;
}

/** 把人的答复翻成表单内容。选项不在问题里、或者该填数字却填了别的，都不替人改，直接报错。 */
export function elicitationContent(ask: QuestionAsk, response: { optionId: string } | { text: string }): Record<string, unknown> {
  if (ask.mode === 'unsupported') throw new Error('这个请求 Ruddan 没法答复');
  if (ask.mode === 'choice') {
    if (!('optionId' in response)) throw new Error('这个问题只能从给出的选项里选');
    const picked = ask.options.find((option) => option.id === response.optionId);
    if (picked === undefined) throw new Error(`这个选项不在问题里：${response.optionId}`);
    if (ask.valueType === 'boolean') return { [ask.field]: response.optionId === 'true' };
    return { [ask.field]: picked.id };
  }
  if ('optionId' in response) throw new Error('这个问题要直接写一句答复');
  if (ask.valueType === 'number') {
    const value = Number(response.text);
    if (response.text.trim() === '' || !Number.isFinite(value)) throw new Error('这个问题要填一个数字');
    return { [ask.field]: value };
  }
  return { [ask.field]: response.text };
}
