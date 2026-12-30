/**
 * codex app-server 的线格式：一行一条 JSON-RPC 2.0，走标准输入输出。codex 是服务端，Ruddan 是客户端。
 * 这里只有纯函数：切行、编解码、把协议消息翻译成 Ruddan 的东西，方便拿录制的消息直接测。
 * 形状照标杆仓库 t3code 的 `packages/effect-codex-app-server`（它由 codex 官方的协议 schema 生成）只读核对，没有执行其代码。
 * 新旧两套说法都认：`thread/start`、`turn/start` 与 `item/*` 这一组是现在的；`execCommandApproval`、`applyPatchApproval` 是更早的版本留下的。
 * 这里的夹具是自己照 schema 手写的脚本，不是从真实 codex 录的。拿不准的地方标了「近似，待用真实提供方录制替换」。
 */

import type { PermissionRequestKind, ProviderEvent } from '@marina/provider-core';
import type { ModeOverride } from './plan.ts';

// ---------- 切行与编解码 ----------

/** 把输出流按行切开。一行就是一条消息；单行超过上限，说明对端不是在说这个协议，或者出了故障。 */
export class LineSplitter {
  private readonly maxBytes: number;
  private buffer = '';

  constructor(maxBytes = 32 * 1024 * 1024) {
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
      throw new Error(`codex 发来的一行超过 ${this.maxBytes} 字节，不像是一条协议消息`);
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

/** 一串短文本。任何一项不是字符串就整串不要。 */
function listOfStrings(value: unknown, maxItems: number, maxLength: number): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length > maxLength || item.includes('\0')) return null;
    out.push(item);
  }
  return out;
}

const clip = (value: string, max: number): string => (value.length <= max ? value : `${value.slice(0, max)}…`);

const LIMITS = { options: 32, optionId: 256, label: 1024, args: 32, arg: 4096, paths: 128, path: 4096 } as const;

/** 解析一行。codex 的消息不带 jsonrpc 字段，带了的也认。空行、不是 JSON 的都返回 null。 */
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
    const error = objectOf(message.error);
    if (error === null) return 'error' in message ? { id, error: { code: -32603, message: 'codex 发来一条看不懂的错误应答' } } : { id, result: message.result };
    return { id, error: { code: typeof error.code === 'number' ? error.code : -32603, message: text(error.message) ?? '没有说明原因', data: error.data } };
  }
  return null;
}

/** codex 用 JSON-RPC 错误回绝了一个请求。 */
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
  return `codex 拒绝了 ${method}：${text(error.message) ?? '没有说明原因'}（错误码 ${error.code}）`;
}

/** 近似：跟标杆实现一致，发出去的消息不带 jsonrpc 字段。 */
const line = (message: Record<string, unknown>): string => `${JSON.stringify(message)}\n`;

// ---------- 发出去的消息 ----------

export interface ClientInfo {
  name: string;
  version: string;
}

/**
 * 运行策略。approvalPolicy 是 codex 什么时候来问：untrusted 差不多每一步都问，on-request 由它自己判断，never 从不问。
 * sandbox 是它能动多大范围：read-only、workspace-write（工作目录内可写）、danger-full-access。
 * 这两项由驱动按线程的模式给出（见 driver.ts），命令行参数里不许再写。
 */
export interface Policy {
  approvalPolicy: 'untrusted' | 'on-request' | 'never';
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
}

export function buildInitialize(id: number, client: ClientInfo): string {
  // experimentalApi：thread/start、turn/start 这一组方法在协议里标着试验性质，要声明了才发全。
  return line({ id, method: 'initialize', params: { clientInfo: { ...client, title: client.name }, capabilities: { experimentalApi: true } } });
}

/** 握手的第二步，是通知，没有应答。 */
export function buildInitialized(): string {
  return line({ method: 'initialized' });
}

export function buildThreadStart(id: number, cwd: string, policy: Policy, model?: string | null): string {
  return line({ id, method: 'thread/start', params: { cwd, ...(model ? { model } : {}), approvalPolicy: policy.approvalPolicy, sandbox: policy.sandbox } });
}

export function buildThreadResume(id: number, threadId: string, cwd: string, policy: Policy, model?: string | null): string {
  return line({
    id,
    method: 'thread/resume',
    params: { threadId, cwd, ...(model ? { model } : {}), approvalPolicy: policy.approvalPolicy, sandbox: policy.sandbox, excludeTurns: true },
  });
}

export function buildLastTurn(id: number, threadId: string): string {
  return line({ id, method: 'thread/turns/list', params: { threadId, itemsView: 'notLoaded', sortDirection: 'desc', limit: 1 } });
}

/** 严格续接只认已结束的最后一轮，空页、运行中或协议形态不符都不能继续。 */
export function confirmsLastTurn(value: unknown, expected: string): boolean {
  const data = objectOf(value)?.data;
  if (!Array.isArray(data) || data.length !== 1) return false;
  const turn = objectOf(data[0]);
  return turn?.id === expected && (turn.status === 'completed' || turn.status === 'interrupted' || turn.status === 'failed');
}

/**
 * 开始一轮。图片按数据地址给（mediaType 是按文件头认出来的，不是客户端声明的）；没有文字时只给图片。
 * 可选的 model 与 effort 按官方 TurnStartParams 传入。未指定的字段交给提供方。
 */
export function buildTurnStart(id: number, threadId: string, prompt: string, images: { mediaType: string; data: string }[] = [],
  model?: string, effort?: string, mode?: ModeOverride): string {
  // collaborationMode 的模型和力度优先于顶层参数，两者只传一处。
  const selection = mode ?? { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  return line({ id, method: 'turn/start', params: { threadId, ...selection, input: [
    ...(prompt.trim() === '' ? [] : [{ type: 'text', text: prompt }]),
    ...images.map(image => ({ type: 'image', url: 'data:' + image.mediaType + ';base64,' + image.data })),
  ] } });
}

export function buildTurnInterrupt(id: number, threadId: string, turnId: string): string {
  return line({ id, method: 'turn/interrupt', params: { threadId, turnId } });
}

/** 智能体调了一个 Ruddan 不做的方法。如实回绝，免得它一直等（DP-3）。 */
export function buildRpcError(id: JsonRpcId, code: number, message: string): string {
  return line({ id, error: { code, message } });
}

export const METHOD_NOT_FOUND = -32601;

/** 新一组审批的应答：accept、acceptForSession、decline 之一。 */
export function buildApprovalResult(id: JsonRpcId, result: Record<string, unknown>): string {
  return line({ id, result });
}

export function buildUserInputResult(id: JsonRpcId, answers: Record<string, { answers: string[] }>): string {
  return line({ id, result: { answers } });
}

export function buildElicitationResult(id: JsonRpcId, action: 'accept' | 'decline' | 'cancel', content?: Record<string, unknown>): string {
  return line({ id, result: content === undefined ? { action } : { action, content } });
}

// ---------- 握手与线程标识 ----------

/** thread/start、thread/resume 的应答与 thread/started 通知里都带着线程标识。 */
export function threadIdOf(value: unknown): string | null {
  return text(objectOf(objectOf(value)?.thread)?.id);
}

/** turn/start 的应答里带着这一轮的标识。 */
export function turnIdOf(value: unknown): string | null {
  return text(objectOf(objectOf(value)?.turn)?.id);
}

// ---------- codex 发来的请求 ----------

/**
 * 审批卡上的三个选项。标识是这个驱动自己的说法；codex 只认三种决定：
 * accept 放行这一次，acceptForSession 放行并在本次会话里记住，decline 拒绝（智能体会换个做法把这一轮走完）。
 * 协议里还有 cancel（拒绝并立刻中止整轮）：中止用线程的“停止”更直接，这里不放进卡片。
 */
export const APPROVAL_OPTIONS: readonly { id: string; label: string }[] = [
  { id: 'accept', label: '允许' },
  { id: 'acceptForSession', label: '本次会话内都允许' },
  { id: 'decline', label: '拒绝' },
];

export const APPROVAL_OUTCOMES: Readonly<Record<string, 'allow' | 'deny'>> = { accept: 'allow', acceptForSession: 'allow', decline: 'deny' };

export type ApprovalDecision = 'accept' | 'acceptForSession' | 'decline';

/** 新的一组（command、fileChange）与旧的一组（legacyCommand、legacyPatch）应答的说法不一样。 */
export type ApprovalStyle = 'command' | 'fileChange' | 'legacyCommand' | 'legacyPatch';

export interface ApprovalRequest {
  kind: 'approval';
  rawId: JsonRpcId;
  /** 这条请求属于哪个 codex 线程；子智能体的请求带着它自己的线程标识。 */
  threadId: string | null;
  /** 交给 Ruddan 的请求标识。 */
  requestId: string;
  category: Extract<PermissionRequestKind, 'command' | 'fileEdit'>;
  summary: string;
  command: string[] | null;
  paths: string[] | null;
  style: ApprovalStyle;
}

export interface UserInputQuestion {
  /** codex 给的问题标识，答复时原样带回去。 */
  id: string;
  header: string;
  text: string;
  /** null 表示自由输入。 */
  options: { id: string; label: string }[] | null;
  /** 允许在选项之外自己写一句。 */
  isOther: boolean;
}

export interface UserInputRequest {
  kind: 'userInput';
  rawId: JsonRpcId;
  threadId: string | null;
  /** 交给 Ruddan 的请求标识：工具调用的标识。一次问好几题时，后面几题在它后面加 #序号。 */
  requestId: string;
  questions: UserInputQuestion[];
}

/** MCP 服务器想向用户要一项信息（elicitation）。提问卡只有“从选项里选”与“写一句”两种，所以只接得住恰好一项的简单表单。 */
export type SimpleQuestion = { mode: 'choice'; field: string; options: { id: string; label: string }[] } | { mode: 'text'; field: string };

export interface ElicitationRequest {
  kind: 'elicitation';
  rawId: JsonRpcId;
  threadId: string | null;
  requestId: string;
  text: string;
  question: SimpleQuestion;
}

export interface UnsupportedRequest {
  kind: 'unsupported';
  rawId: JsonRpcId;
  threadId: string | null;
  method: string;
  /** 给人看的说明：codex 想要什么，Ruddan 为什么不给。 */
  message: string;
}

export type IncomingRequest = ApprovalRequest | UserInputRequest | ElicitationRequest | UnsupportedRequest;

/** 翻译通知时要用到的上下文：哪些消息已经逐字流过、见过的文件修改、见过的子智能体。由会话持有，这里只读写。 */
export interface NoticeContext {
  usageTotals: Set<string>;
  /** 已经逐字流过的助手消息：完成通知里的全文不再重复发。 */
  streamedItems: Set<string>;
  /** 见过的文件修改项：审批请求来时用它给出文件列表。 */
  fileChanges: Map<string, string[]>;
  /** 子智能体的 codex 线程标识 → 名字。 */
  subagents: Map<string, string>;
  activeAgents: Set<string>;
}

export const createNoticeContext = (): NoticeContext => ({
  usageTotals: new Set(), streamedItems: new Set(), fileChanges: new Map(), subagents: new Map(), activeAgents: new Set(),
});

function childStatus(ctx: NoticeContext, taskId: string, status: unknown, name?: string): ProviderEvent[] {
  if (status === 'started' || status === 'pendingInit' || status === 'running') {
    if (name) ctx.subagents.set(taskId, name);
    if (ctx.activeAgents.has(taskId)) return [];
    ctx.activeAgents.add(taskId);
    return [{ type: 'background.started', taskId, name: ctx.subagents.get(taskId) ?? '子智能体', nativeAgent: true }];
  }
  if (status !== 'completed' && status !== 'interrupted' && status !== 'errored' && status !== 'shutdown' && status !== 'notFound') return [];
  if (!ctx.activeAgents.delete(taskId)) return [];
  if (status === 'completed') return [{ type: 'background.ended', taskId }];
  const outcome = status === 'errored' ? 'failed' : status === 'interrupted' ? 'interrupted' : 'unconfirmed';
  return [{ type: 'background.ended', taskId, outcome }];
}

const pathsOfChanges = (changes: unknown): string[] | null => {
  if (!Array.isArray(changes) || changes.length > LIMITS.paths) return null;
  const out: string[] = [];
  for (const change of changes) {
    const path = text(objectOf(change)?.path);
    if (path === null) return null;
    out.push(path);
  }
  return out.length === 0 ? null : out;
};

function summaryOfPaths(paths: string[] | null, verb: string): string {
  if (paths === null) return verb;
  if (paths.length === 1) return `${verb} ${paths[0] ?? ''}`;
  return `${verb} ${paths.length} 个文件：${paths.slice(0, 3).join('、')}${paths.length > 3 ? '…' : ''}`;
}

/** 智能体工具向用户提问时，一题在提问卡上的样子。选项的标识就是选项的名字。 */
function questionOf(raw: Record<string, unknown>): UserInputQuestion | null {
  const id = text(raw.id);
  const body = text(raw.question);
  if (id === null || body === null) return null;
  const given = raw.options;
  let options: { id: string; label: string }[] | null = null;
  if (Array.isArray(given) && given.length > 0) {
    if (given.length > LIMITS.options) return null;
    options = [];
    for (const item of given) {
      const option = objectOf(item);
      const label = text(option?.label);
      if (option === null || label === null || label.length > LIMITS.optionId) return null;
      const description = text(option.description);
      options.push({ id: label, label: clip(description === null ? label : `${label}：${description}`, LIMITS.label) });
    }
  }
  return { id, header: text(raw.header) ?? '', text: body, options, isOther: raw.isOther === true };
}

/** 表单里恰好一项、而且是不涉密的字符串或枚举时，变成一张提问卡；其余的接不住。 */
function simpleQuestionOf(schema: unknown): SimpleQuestion | null {
  const root = objectOf(schema);
  const properties = objectOf(root?.properties);
  if (root === null || properties === null) return null;
  const names = Object.keys(properties).filter((name) => objectOf(properties[name]) !== null);
  if (names.length !== 1) return null;
  const field = names[0] ?? '';
  const prop = objectOf(properties[field]) ?? {};
  if (prop.format === 'password' || prop.writeOnly === true || prop.isSecret === true) return null;
  const variants = prop.enum;
  if (Array.isArray(variants) && variants.length > 0) {
    if (variants.length > LIMITS.options) return null;
    const options: { id: string; label: string }[] = [];
    for (const variant of variants) {
      const value = text(variant);
      if (value === null || value.length > LIMITS.optionId) return null;
      options.push({ id: value, label: value });
    }
    return { mode: 'choice', field, options };
  }
  if (prop.type === 'string') return { mode: 'text', field };
  return null;
}

const UNSUPPORTED: Record<string, string> = {
  // 平台红线：登录只发生在未修改的官方程序里；Ruddan 不读取、不存储、不转发任何凭据或令牌。
  'account/chatgptAuthTokens/refresh': 'codex 想让 Ruddan 替它刷新登录令牌。Ruddan 不读取、不转发任何凭据，已经拒绝；需要登录时请在你自己的 codex 里完成',
  'attestation/generate': 'codex 想让 Ruddan 做一次设备证明，Ruddan 不做这件事，已经拒绝',
  'item/tool/call': 'codex 想调用一个由客户端提供的工具。Ruddan 没有提供任何这类工具，已经拒绝',
  'item/permissions/requestApproval': 'codex 想申请一组权限。Ruddan 的审批卡还显示不了这种请求，已经拒绝',
};

/** 读一条 codex 发来的请求。读不出能交给人的样子时归为“不支持”，由会话如实回绝。 */
export function serverRequestOf(
  message: RpcRequest,
  context: Pick<NoticeContext, 'fileChanges'> = createNoticeContext(),
): IncomingRequest {
  const rawId = message.id ?? '';
  const params = objectOf(message.params) ?? {};
  const threadId = text(params.threadId) ?? text(params.conversationId);

  switch (message.method) {
    case 'item/commandExecution/requestApproval':
    case 'execCommandApproval': {
      const legacy = message.method === 'execCommandApproval';
      const itemId = legacy ? text(params.callId) : (text(params.approvalId) ?? text(params.itemId));
      const command = legacy ? listOfStrings(params.command, LIMITS.args, LIMITS.arg) : commandOf(params.command);
      if (itemId === null || command === null) break;
      const reason = text(params.reason);
      return {
        kind: 'approval',
        rawId,
        threadId,
        requestId: itemId,
        category: 'command',
        summary: reason ?? '运行命令',
        command,
        paths: null,
        style: legacy ? 'legacyCommand' : 'command',
      };
    }
    case 'item/fileChange/requestApproval':
    case 'applyPatchApproval': {
      const legacy = message.method === 'applyPatchApproval';
      const itemId = legacy ? text(params.callId) : text(params.itemId);
      if (itemId === null) break;
      const changes = legacy ? objectOf(params.fileChanges) : null;
      const paths = legacy ? (changes === null ? null : Object.keys(changes).slice(0, LIMITS.paths)) : (context.fileChanges.get(itemId) ?? null);
      const reason = text(params.reason);
      return {
        kind: 'approval',
        rawId,
        threadId,
        requestId: itemId,
        category: 'fileEdit',
        summary: reason ?? (paths === null ? '修改文件' : summaryOfPaths(paths, '修改')),
        command: null,
        paths,
        style: legacy ? 'legacyPatch' : 'fileChange',
      };
    }
    case 'item/tool/requestUserInput': {
      const itemId = text(params.itemId);
      const questions: UserInputQuestion[] = [];
      const given = params.questions;
      if (itemId !== null && Array.isArray(given) && given.length <= LIMITS.options) {
        for (const raw of given) {
          const question = questionOf(objectOf(raw) ?? {});
          if (question === null) break;
          questions.push(question);
        }
      }
      if (itemId === null || questions.length === 0) break;
      return { kind: 'userInput', rawId, threadId, requestId: itemId, questions };
    }
    case 'mcpServer/elicitation/request': {
      const elicitationId = text(params.elicitationId);
      const requestId = elicitationId ?? rawId.toString();
      const body = text(params.message) ?? '智能体的 MCP 服务器想向你了解一些情况';
      const form = params.mode === 'form' || params.mode === 'openai/form' || params.mode === 'openaiForm';
      const question = form ? simpleQuestionOf(params.requestedSchema) : null;
      if (!form || question === null) {
        return {
          kind: 'unsupported',
          rawId,
          threadId,
          method: message.method,
          message: form
            ? `${body}。Ruddan 的提问卡只接得住单个不涉密的文本项，这份表单接不住，已经婉拒`
            : `${body}。Ruddan 的提问卡不打开网页，已经婉拒`,
        };
      }
      return { kind: 'elicitation', rawId, threadId, requestId, text: body, question };
    }
    default:
      break;
  }
  return {
    kind: 'unsupported',
    rawId,
    threadId,
    method: message.method,
    message: UNSUPPORTED[message.method] ?? `codex 发来一个 Ruddan 不支持的请求（${message.method}），已经拒绝`,
  };
}

/** 一条命令。新协议给一个字符串，旧协议给字符串数组。原样带上，不拆词、不解读。 */
function commandOf(command: unknown): string[] | null {
  if (typeof command === 'string') return command.length <= LIMITS.arg && !command.includes('\0') ? [command] : null;
  return listOfStrings(command, LIMITS.args, LIMITS.arg);
}

/** 选项标识对应哪种决定。不是这三个之一就是 null。 */
export function approvalDecisionOf(optionId: string): ApprovalDecision | null {
  return optionId === 'accept' || optionId === 'acceptForSession' || optionId === 'decline' ? optionId : null;
}

/** 审批的决定翻成应答。旧的两种审批用的是另一套说法，拒绝时还能带一句话。 */
export function approvalResult(request: ApprovalRequest, decision: ApprovalDecision, rejection: string | null): Record<string, unknown> {
  if (request.style === 'command' || request.style === 'fileChange') return { decision };
  if (decision === 'accept') return { decision: 'approved' };
  if (decision === 'acceptForSession') return { decision: 'approved_for_session' };
  return { decision: { denied: { rejection: rejection ?? '用户拒绝了这次操作' } } };
}

/** 自由输入的答复按字段的类型转换。转换不了就报错，不替人改。 */
export function elicitationContent(question: SimpleQuestion, response: { optionId: string } | { text: string }): Record<string, unknown> {
  if (question.mode === 'choice') {
    if (!('optionId' in response)) throw new Error('这个问题只能从给出的选项里选');
    if (!question.options.some((option) => option.id === response.optionId)) throw new Error(`这个选项不在问题里：${response.optionId}`);
    return { [question.field]: response.optionId };
  }
  if ('optionId' in response) throw new Error('这个问题要直接写一句答复');
  return { [question.field]: response.text };
}

// ---------- codex 发来的通知 ----------

export interface RateWindow {
  windowDurationMins?: number;
  usedPercent: number;
  /** 重置时间，换成毫秒。近似：codex 给的是纪元秒，待用真实提供方录制确认。 */
  resetsAt: number | null;
}

export type Signal =
  | { kind: 'events'; events: ProviderEvent[] }
  | { kind: 'thread-started'; threadId: string }
  | { kind: 'turn-started'; threadId: string; turnId: string }
  | { kind: 'turn-ended'; threadId: string; turnId: string; status: 'completed' | 'interrupted' | 'failed'; error: string | null; limited: boolean }
  | { kind: 'error'; threadId: string | null; message: string; willRetry: boolean; limited: boolean }
  | { kind: 'request-resolved'; requestId: string }
  | { kind: 'rate-limits'; primary: RateWindow | null; secondary: RateWindow | null }
  | { kind: 'ignore' };

const PREVIEW = 2000;

/** 只放预览。命令的完整输出留在 codex 自己的记录里，不进事件流。 */
function previewOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const shown = typeof value === 'string' ? value : JSON.stringify(value);
  if (shown === undefined || shown === '') return null;
  return shown.length <= PREVIEW ? shown : `…${shown.slice(-PREVIEW)}`;
}

const durationOf = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null);

/** 一条工具条目开始或结束时的事件。认不出的条目不往前传，也不解读。 */
export function itemEvents(item: Record<string, unknown>, done: boolean, context: NoticeContext): ProviderEvent[] {
  const id = text(item.id);
  if (id === null) return [];
  switch (item.type) {
    case 'agentMessage': {
      // 逐字增量已经流过的，完成通知里的全文不再发一遍。
      const body = text(item.text);
      if (!done || body === null || context.streamedItems.has(id)) return [];
      return [{ type: 'text.delta', text: body }];
    }
    case 'commandExecution': {
      const command = clip(text(item.command) ?? '未说明的命令', 200);
      if (!done) return [{ type: 'tool.call', callId: id, name: 'command', summary: command, input: previewOf(item.command) }];
      const exited = item.exitCode;
      const ok = item.status === 'completed' && (exited === null || exited === undefined || exited === 0);
      return [{ type: 'tool.result', callId: id, ok, summary: command, outputPreview: previewOf(item.aggregatedOutput), durationMs: durationOf(item.durationMs) }];
    }
    case 'fileChange': {
      const paths = pathsOfChanges(item.changes);
      const summary = summaryOfPaths(paths, '修改');
      if (!done) {
        if (paths !== null) context.fileChanges.set(id, paths);
        return [{ type: 'tool.call', callId: id, name: 'fileChange', summary, input: previewOf(item.changes) }];
      }
      return [{ type: 'tool.result', callId: id, ok: item.status === 'completed', summary }];
    }
    case 'mcpToolCall': {
      const server = text(item.server) ?? 'mcp';
      const tool = text(item.tool) ?? 'tool';
      const summary = `${server} 的 ${tool}`;
      if (!done) return [{ type: 'tool.call', callId: id, name: `${server}/${tool}`, summary, input: previewOf(item.arguments) }];
      return [
        { type: 'tool.result', callId: id, ok: item.status === 'completed', summary, outputPreview: previewOf(item.result ?? item.error), durationMs: durationOf(item.durationMs) },
      ];
    }
    case 'webSearch': {
      const query = clip(text(item.query) ?? '搜索网页', 200);
      return done ? [{ type: 'tool.result', callId: id, ok: true, summary: query }] : [{ type: 'tool.call', callId: id, name: 'webSearch', summary: query }];
    }
    case 'imageView': {
      const path = clip(text(item.path) ?? '查看图片', LIMITS.path);
      return done ? [{ type: 'tool.result', callId: id, ok: true, summary: path }] : [{ type: 'tool.call', callId: id, name: 'imageView', summary: path }];
    }
    case 'dynamicToolCall': {
      const tool = clip(text(item.tool) ?? '工具', 200);
      if (!done) return [{ type: 'tool.call', callId: id, name: tool, summary: tool, input: previewOf(item.arguments) }];
      return [{ type: 'tool.result', callId: id, ok: item.status === 'completed' && item.success !== false, summary: tool }];
    }
    case 'subAgentActivity': {
      const agentThreadId = text(item.agentThreadId);
      if (agentThreadId === null) return [];
      return childStatus(context, agentThreadId, item.kind, clip(text(item.agentPath) ?? '子智能体', 200));
    }
    case 'collabAgentToolCall': {
      // spawnAgent、wait 等调用本身的完成不代表接收方已结束。只接受逐个报告的实际状态。
      const states = objectOf(item.agentsStates);
      if (!states) return [];
      const receivers = listOfStrings(item.receiverThreadIds, LIMITS.paths, LIMITS.path);
      const events: ProviderEvent[] = [];
      for (const taskId of receivers ?? []) {
        if (!taskId || !Object.hasOwn(states, taskId)) continue;
        events.push(...childStatus(context, taskId, objectOf(states[taskId])?.status));
      }
      return events;
    }
    default:
      // 不暴露推理过程、用户消息回显及工具原始输出。独立的计划条目由活动回合处理。
      return [];
  }
}

/** 近似：codex 的错误信息多半是一个字符串，额度与限流只能看字样；带 HTTP 状态码的看是不是 429。 */
const LIMIT_ERROR = /usagelimit|ratelimit|usage[ _-]?limit|rate[ _-]?limit|\b429\b|too many requests|quota/i;

export function isLimitError(error: unknown): boolean {
  const record = objectOf(error);
  const info = record?.codexErrorInfo;
  if (typeof info === 'string' && LIMIT_ERROR.test(info)) return true;
  const status = objectOf(objectOf(info)?.httpConnectionFailed)?.httpStatusCode ?? objectOf(info)?.httpStatusCode;
  if (status === 429) return true;
  return typeof record?.message === 'string' && LIMIT_ERROR.test(record.message);
}

export function errorOf(error: unknown): string | null {
  const record = objectOf(error);
  const message = text(record?.message);
  if (message === null) return null;
  const details = text(record?.additionalDetails);
  return details === null ? message : `${message}（${details}）`;
}

/** 纪元秒换成毫秒（Ruddan 里的时间一律是毫秒）。看着已经是毫秒的就原样用。 */
function epochMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
}

const windowOf = (value: unknown): RateWindow | null => {
  const record = objectOf(value);
  if (record === null || typeof record.usedPercent !== 'number') return null;
  const minutes = record.windowDurationMins;
  return { usedPercent: record.usedPercent, resetsAt: epochMs(record.resetsAt),
    ...(typeof minutes === 'number' && Number.isSafeInteger(minutes) && minutes > 0 ? { windowDurationMins: minutes } : {}) };
};

/** 翻译一条通知。与这个会话无关的线程（子智能体自己的线程）由会话在外层过滤。 */
export function notificationOf(method: string, params: unknown, context: NoticeContext): Signal {
  const body = objectOf(params) ?? {};
  const threadId = text(body.threadId);
  switch (method) {
    case 'thread/started': {
      const started = threadIdOf(body);
      return started === null ? { kind: 'ignore' } : { kind: 'thread-started', threadId: started };
    }
    case 'turn/started': {
      const turnId = text(objectOf(body.turn)?.id);
      return threadId === null || turnId === null ? { kind: 'ignore' } : { kind: 'turn-started', threadId, turnId };
    }
    case 'turn/completed': {
      const turn = objectOf(body.turn);
      const turnId = text(turn?.id);
      const status = turn?.status;
      if (threadId === null || turnId === null) return { kind: 'ignore' };
      if (status !== 'completed' && status !== 'interrupted' && status !== 'failed') return { kind: 'ignore' };
      return { kind: 'turn-ended', threadId, turnId, status, error: errorOf(turn?.error), limited: isLimitError(turn?.error) };
    }
    case 'error':
      return {
        kind: 'error',
        threadId,
        message: errorOf(body.error) ?? 'codex 报了一个没有说明的错误',
        willRetry: body.willRetry === true,
        limited: isLimitError(body.error),
      };
    case 'item/agentMessage/delta': {
      const delta = text(body.delta);
      if (delta === null) return { kind: 'ignore' };
      const itemId = text(body.itemId);
      if (itemId !== null) context.streamedItems.add(itemId);
      return { kind: 'events', events: [{ type: 'text.delta', text: delta }] };
    }
    case 'item/started':
    case 'item/completed': {
      const item = objectOf(body.item);
      if (item === null) return { kind: 'ignore' };
      return { kind: 'events', events: itemEvents(item, method === 'item/completed', context) };
    }
    case 'thread/tokenUsage/updated': {
      const usage = objectOf(body.tokenUsage);
      const last = objectOf(usage?.last);
      if (last === null) return { kind: 'ignore' };
      const input = count(last.inputTokens);
      const output = count(last.outputTokens);
      if (input === null && output === null) return { kind: 'ignore' };
      // 只用稳定的累计计数去重。连续两次 last 完全相同也可能是两个真实步骤。
      const cumulative = objectOf(usage?.total);
      const sum = count(cumulative?.totalTokens);
      const totalIn = count(cumulative?.inputTokens);
      const totalOut = count(cumulative?.outputTokens);
      if ((sum ?? 0) > 0 || (totalIn !== null && totalOut !== null && totalIn + totalOut > 0)) {
        const key = JSON.stringify([text(body.threadId), text(body.turnId), totalIn, totalOut, sum]);
        if (context.usageTotals.has(key)) return { kind: 'ignore' };
        context.usageTotals.add(key);
        if (context.usageTotals.size > 2048) context.usageTotals.delete(context.usageTotals.values().next().value!);
      }
      const cached = count(last.cachedInputTokens);
      const writes = count(last.cacheWriteInputTokens);
      const total = count(last.totalTokens);
      const window = count(usage?.modelContextWindow);
      const used = total !== null && window !== null && window > 0 ? Math.round((total / window) * 1000) / 10 : null;
      return { kind: 'events', events: [{ type: 'usage', inputTokens: input ?? 0, outputTokens: output ?? 0,
        ...(cached ? { cachedTokens: cached } : {}), ...(writes ? { cacheWriteTokens: writes } : {}), contextUsedPct: used }] };
    }
    case 'serverRequest/resolved': {
      const requestId = text(body.requestId) ?? (typeof body.requestId === 'number' ? String(body.requestId) : null);
      return requestId === null ? { kind: 'ignore' } : { kind: 'request-resolved', requestId };
    }
    case 'account/rateLimits/updated': {
      const limits = objectOf(body.rateLimits);
      return { kind: 'rate-limits', primary: windowOf(limits?.primary), secondary: windowOf(limits?.secondary) };
    }
    default:
      // 线程状态、计划、补丁、命令输出流、各种警告与账户变化等：契约里没有对应的事件。
      return { kind: 'ignore' };
  }
}

const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
