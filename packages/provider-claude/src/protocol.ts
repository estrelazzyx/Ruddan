/**
 * Claude Code 命令行流式协议的编解码。只有纯函数，不起进程。
 *
 * 形状依据（都只读参考，没有执行标杆仓库的任何代码）：
 * - 真实录制：Claude Code 2.1.322，见 `test/fixtures/recorded-2.1.322.ndjson` 与
 *   `test/fixtures/recorded-tasks-2.1.322.ndjson`（取自标杆仓库 t3code 的
 *   `apps/server/src/orchestration-v2/testkit/fixtures` 下各个用例目录里的 `claude_transcript.ndjson`）。
 * - 假对端：t3code 的 `apps/server/src/provider/testing/ProviderInstanceRegistryLive.fixture.mjs`。
 * 没有录到样本、凭已有知识写的地方都标了「近似」，待用真实提供方录制替换。
 */

import type { PermissionRequestKind, ProviderEvent } from '@marina/provider-core';

export interface Usage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_1h_input_tokens?: number };
  cache_read_input_tokens?: number;
  output_tokens?: number;
}

/** 提供方发来的一帧。只列这个驱动用到的字段，其余的原样放过、不解读。 */
export interface InboundFrame {
  type: string;
  subtype?: string;
  session_id?: string;
  /** 不为空表示这一帧来自子智能体，是它自己的活动。 */
  parent_tool_use_id?: string | null;
  message?: { id?: string; role?: string; content?: unknown; model?: string };
  event?: unknown;
  model?: string;
  uuid?: string;
  modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number; cacheCreationEphemeral1hInputTokens?: number }>;
  // result
  is_error?: boolean;
  result?: string;
  errors?: string[];
  terminal_reason?: string | null;
  usage?: Usage;
  // system/api_retry
  error_status?: number;
  error?: string;
  retry_delay_ms?: number;
  attempt?: number;
  max_retries?: number;
  // 后台任务
  task_id?: string;
  task_type?: string;
  subagent_type?: string;
  description?: string;
  /** task_updated 里改了什么。 */
  patch?: { status?: string };
  status?: string;
  /** background_tasks_changed 里当前全部后台任务。 */
  tasks?: { task_id?: string; task_type?: string; subagent_type?: string; description?: string }[];
  // control_request：提供方向我们提的请求
  request_id?: string;
  request?: { subtype?: string; tool_name?: string; input?: unknown; tool_use_id?: string };
  // control_response：提供方对我们发出去的控制请求的回执
  response?: { subtype?: string; request_id?: string; response?: unknown; error?: string };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 一行一帧的 JSON。不是 JSON 对象的行（例如日志噪声）返回 null。 */
export function parseFrame(line: string): InboundFrame | null {
  try {
    const value: unknown = JSON.parse(line);
    if (isRecord(value) && typeof value.type === 'string') return value as unknown as InboundFrame;
  } catch {
    // 不是 JSON。
  }
  return null;
}

export function buildUserMessage(text: string, images: { mediaType: string; data: string }[] = []): string {
  const frame = { type: 'user', message: { role: 'user', content: [
    ...images.map(({ mediaType, data }) => ({ type: 'image', source: { type: 'base64', media_type: mediaType, data } })),
    { type: 'text', text },
  ] } };
  return `${JSON.stringify(frame)}\n`;
}

/** 允许一次工具调用。updatedInput 只在回答提问时才有：把人选的选项交还给提供方。 */
export function buildAllowResponse(requestId: string, updatedInput?: Record<string, unknown>): string {
  const response: Record<string, unknown> = { behavior: 'allow' };
  if (updatedInput !== undefined) response.updated_input = updatedInput;
  const frame = { type: 'control_response', response: { subtype: 'success', request_id: requestId, response } };
  return `${JSON.stringify(frame)}\n`;
}

/** 拒绝一次工具调用，并把理由原样交给提供方。 */
export function buildDenyResponse(requestId: string, message: string): string {
  const frame = {
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response: { behavior: 'deny', message } },
  };
  return `${JSON.stringify(frame)}\n`;
}

/** 认不出的控制请求如实回绝。措辞照提供方自己对认不出的请求的说法，不伪造应答（DP-3）。 */
export function buildUnsupportedResponse(requestId: string, subtype: string): string {
  const frame = {
    type: 'control_response',
    response: { subtype: 'error', request_id: requestId, error: `Unsupported control request subtype: ${subtype}` },
  };
  return `${JSON.stringify(frame)}\n`;
}

/** 请求中断当前回合。近似：这个子类型没有录到样本。 */
export function buildInterruptRequest(requestId: string): string {
  const frame = { type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } };
  return `${JSON.stringify(frame)}\n`;
}

/** Claude Code 2.1.358 流式控制通道。旧版的空成功回执无法证明模式已切换。 */
export type TurnMode = 'default' | 'acceptEdits' | 'plan';

/** 只改变当前进程的下一次推理，不写用户设置。null 清除此处的覆盖。 */
export function buildEffortRequest(requestId: string, level?: string): string {
  const request = { subtype: 'apply_flag_settings', settings: { effortLevel: level ?? null } };
  return JSON.stringify({ type: 'control_request', request_id: requestId, request }) + '\n';
}

export function buildModeRequest(requestId: string, mode: TurnMode): string {
  const request = { subtype: 'set_permission_mode', mode };
  return JSON.stringify({ type: 'control_request', request_id: requestId, request }) + '\n';
}

export function confirmedMode(response: InboundFrame['response'], expected: TurnMode): boolean {
  if (response?.subtype !== 'success' || !isRecord(response.response)) return false;
  const mode = response.response.mode;
  return mode === expected || (expected === 'default' && mode === 'manual');
}

export interface PermissionAsk {
  requestId: string;
  toolName: string;
  toolUseId: string | null;
  input: Record<string, unknown>;
}

/**
 * 控制请求里需要人拍板的那种。近似：审批在控制协议里的子类型名没有录到样本，两个名字都认。
 */
export function permissionAskOf(frame: InboundFrame): PermissionAsk | null {
  if (frame.type !== 'control_request' || frame.request === undefined) return null;
  const subtype = frame.request.subtype;
  if (subtype !== 'can_use_tool' && subtype !== 'permission_prompt') return null;
  const requestId = frame.request_id;
  const toolName = frame.request.tool_name;
  if (typeof requestId !== 'string' || typeof toolName !== 'string') return null;
  const toolUseId = frame.request.tool_use_id;
  return {
    requestId,
    toolName,
    toolUseId: typeof toolUseId === 'string' ? toolUseId : null,
    input: isRecord(frame.request.input) ? frame.request.input : {},
  };
}

const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/** 这次请求的类别，以及要执行的确切命令、要写入的文件（FR-INB-03）。原样取自工具的输入。 */
export function permissionMeta(toolName: string, input: unknown): {
  kind: PermissionRequestKind;
  detail: { command: string[] | null; paths: string[] | null };
} {
  const record = isRecord(input) ? input : {};
  const command = typeof record.command === 'string' ? [record.command] : null;
  const paths: string[] = [];
  for (const key of ['file_path', 'notebook_path']) {
    if (typeof record[key] === 'string') paths.push(record[key] as string);
  }
  const kind: PermissionRequestKind = COMMAND_TOOLS.has(toolName) || command !== null ? 'command' : EDIT_TOOLS.has(toolName) ? 'fileEdit' : 'other';
  return { kind, detail: { command, paths: paths.length > 0 ? paths : null } };
}

export interface QuestionAsk {
  text: string;
  /** 选项标识就用提供方自己的标签：它没有另外的标识，所以不改写、不另造。 */
  options: { id: string; label: string }[];
}

/** 智能体向人提问（AskUserQuestion 工具）。近似：字段名没有录到样本。只取第一问；多选暂不支持。 */
export function questionOf(ask: PermissionAsk): QuestionAsk | null {
  if (ask.toolName !== 'AskUserQuestion' || !Array.isArray(ask.input.questions)) return null;
  const first: unknown = ask.input.questions[0];
  if (!isRecord(first) || typeof first.question !== 'string' || !Array.isArray(first.options)) return null;
  const options: { id: string; label: string }[] = [];
  for (const option of first.options) {
    if (isRecord(option) && typeof option.label === 'string') options.push({ id: option.label, label: option.label });
  }
  if (options.length === 0) return null;
  return { text: first.question, options };
}

/** 回答提问时交还给提供方的输入。近似：answers 的形状没有录到样本。 */
export function answeredInput(ask: PermissionAsk, optionId: string): Record<string, unknown> {
  let question = '';
  if (Array.isArray(ask.input.questions)) {
    const first: unknown = ask.input.questions[0];
    if (isRecord(first) && typeof first.question === 'string') question = first.question;
  }
  return { ...ask.input, answers: { [question]: [optionId] } };
}

const PRIMARY_KEYS = ['command', 'file_path', 'path', 'notebook_path', 'pattern', 'query', 'url', 'prompt'];

function clip(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

/** 活动区与审批卡里的一行说明：智能体想运行什么命令、想写哪个文件。内容原样取自工具的输入。 */
export function summarizeToolUse(name: string, input: unknown): string {
  const record = isRecord(input) ? input : {};
  for (const key of PRIMARY_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return clip(`${name} ${value.trim()}`, 300);
  }
  const keys = Object.keys(record);
  return keys.length === 0 ? name : clip(`${name} ${keys.join(', ')}`, 300);
}

function tokens(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * 这一帧在说额度或限流（FR-PRV-07）。录制样本：`system/api_retry` 带 `error_status: 429`、`error: "rate_limit"`。
 * 提供方给不出重置时间，所以只归类，不带时间。
 */
export function isRateLimitFrame(frame: InboundFrame): boolean {
  if (frame.type !== 'system' || frame.subtype !== 'api_retry') return false;
  if (frame.error_status === 429) return true;
  return typeof frame.error === 'string' && /rate_limit|usage_limit|limit_reached|overloaded/i.test(frame.error);
}

function whole(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * 不是额度或限流的出错重试：提供方自己会接着试，这一轮还没结束，所以只提示一句，不算错误。
 * 数字与说法都原样取自这一帧，没有的就不编。
 * 近似，待用真实提供方录制替换：录制样本里只有额度受限（429）这一种取值，别的错误按同一帧的形状理解。
 */
export function retryNotice(frame: InboundFrame): string {
  const status = whole(frame.error_status);
  const error = typeof frame.error === 'string' && frame.error.trim() !== '' ? clip(frame.error.trim(), 80) : null;
  const said = [status === null ? null : String(status), error].filter((part): part is string => part !== null).join(' ');
  const attempt = whole(frame.attempt);
  const max = whole(frame.max_retries);
  const times = attempt === null ? '' : max === null ? `：第 ${attempt} 次` : `：第 ${attempt} 次，最多 ${max} 次`;
  return `提供方刚才出错了${said === '' ? '' : `（${said}）`}，它自己会接着重试${times}`;
}

function contentBlocks(frame: InboundFrame): Record<string, unknown>[] {
  const content = frame.message?.content;
  if (!Array.isArray(content)) return [];
  const blocks: Record<string, unknown>[] = [];
  for (const block of content) {
    if (isRecord(block)) blocks.push(block);
  }
  return blocks;
}

/**
 * 助手这一帧里的文本与工具调用。思考过程不往前传。
 * 子智能体自己的帧（带 parent_tool_use_id）也不往前传：那是它的内部活动，不该冒充主线程的工具调用。
 */
export function assistantEvents(frame: InboundFrame): ProviderEvent[] {
  if (frame.parent_tool_use_id) return [];
  const events: ProviderEvent[] = [];
  for (const block of contentBlocks(frame)) {
    if (block.type === 'text' && typeof block.text === 'string') {
      events.push({ type: 'text.delta', text: block.text });
    } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      const input = block.input === undefined ? null : clip(JSON.stringify(block.input), 2000);
      events.push({ type: 'tool.call', callId: block.id, name: block.name, summary: summarizeToolUse(block.name, block.input), input });
    }
  }
  return events;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/**
 * 工具结果。录制样本：content 是字符串或内容块数组，出错时带 is_error。
 * 只放预览：原始输出不进事件流（7.5）。
 */
export function toolResultEvents(frame: InboundFrame): ProviderEvent[] {
  if (frame.parent_tool_use_id) return [];
  const events: ProviderEvent[] = [];
  for (const block of contentBlocks(frame)) {
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
    const ok = block.is_error !== true;
    const text = resultText(block.content).trim();
    const firstLine = text.split('\n')[0]?.trim() ?? '';
    events.push({
      type: 'tool.result',
      callId: block.tool_use_id,
      ok,
      summary: clip(firstLine !== '' ? firstLine : ok ? '完成' : '失败', 160),
      outputPreview: clip(text, 600),
    });
  }
  return events;
}

/** 这一回合的用量。输入算上缓存写入与缓存读取的部分，那才是真实的提示词大小。 */
type UsageEvent = Extract<ProviderEvent, { type: 'usage' }>;
export function usageEvent(frame: InboundFrame): UsageEvent | null {
  const usage = frame.usage;
  if (!usage || typeof usage !== 'object') return null;
  const cachedTokens = tokens(usage.cache_read_input_tokens);
  const cacheWriteTokens = tokens(usage.cache_creation_input_tokens);
  const hour = tokens(usage.cache_creation?.ephemeral_1h_input_tokens);
  return {
    type: 'usage',
    inputTokens: tokens(usage.input_tokens) + cacheWriteTokens + cachedTokens,
    outputTokens: tokens(usage.output_tokens),
    ...(cachedTokens ? { cachedTokens } : {}),
    ...(cacheWriteTokens ? { cacheWriteTokens } : {}),
    ...(hour && hour <= cacheWriteTokens ? { cacheWrite1hTokens: hour } : {}),
  };
}

// 某些版本的 modelUsage 包含额外开销。仅当每一列都与本轮 usage 一致时才按模型拆分。
export function resultUsage(frame: InboundFrame, activeModel?: string): UsageEvent[] {
  const total = usageEvent(frame);
  const byModel = frame.modelUsage;
  const parts: UsageEvent[] = [];
  if (byModel && typeof byModel === 'object' && !Array.isArray(byModel)) {
    for (const [model, row] of Object.entries(byModel)) {
      if (!row || typeof row !== 'object') continue;
      const part = usageEvent({ type: 'result', usage: {
        input_tokens: row.inputTokens, output_tokens: row.outputTokens,
        cache_creation: { ephemeral_1h_input_tokens: row.cacheCreationEphemeral1hInputTokens },
        cache_read_input_tokens: row.cacheReadInputTokens, cache_creation_input_tokens: row.cacheCreationInputTokens,
      } });
      if (part) parts.push({ ...part, model });
    }
  }
  if (!total) return parts;
  const fields = ['inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens'] as const;
  if (total.cacheWrite1hTokens && parts.length === 1 && !parts[0]!.cacheWrite1hTokens) {
    parts[0]!.cacheWrite1hTokens = total.cacheWrite1hTokens;
  }
  const sameDuration = !total.cacheWrite1hTokens || parts.reduce((n, part) => n + (part.cacheWrite1hTokens ?? 0), 0) === total.cacheWrite1hTokens;
  if (parts.length && sameDuration && fields.every(k => parts.reduce((sum, part) => sum + (part[k] ?? 0), 0) === (total[k] ?? 0))) return parts;
  const model = parts.length > 1 ? null : parts[0]?.model ?? activeModel;
  return [{ ...total, ...(model !== undefined ? { model } : {}) }];
}

/** 出错的结果帧里给人看的原因。 */
export function describeResultError(frame: InboundFrame): string {
  if (Array.isArray(frame.errors)) {
    const messages = frame.errors.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
    if (messages.length > 0) return clip(messages.join('；'), 400);
  }
  if (typeof frame.result === 'string' && frame.result.trim() !== '') return clip(frame.result, 400);
  const status = typeof frame.error_status === 'number' ? `（HTTP ${frame.error_status}）` : '';
  return `提供方以 ${frame.subtype ?? 'error'} 结束了这一回合${status}`;
}

export interface BackgroundTask {
  taskId: string;
  name: string;
  nativeAgent?: true;
}

// 只认任务类别。Bash、Monitor 和其他任务的说明里即使有 “agent” 也不能推断其角色。
function describeTask(taskId: string, item: Pick<InboundFrame, 'task_type' | 'description' | 'subagent_type'>): BackgroundTask {
  const native = item.task_type === 'local_agent' || item.task_type === 'remote_agent';
  const role = native && typeof item.subagent_type === 'string' ? item.subagent_type : '';
  const name = typeof item.description === 'string' && item.description.trim() ? item.description : role || taskId;
  return { taskId, name, ...(native ? { nativeAgent: true } : {}) };
}

/** `background_tasks_changed` 帧里当前全部后台任务。不是这种帧时返回 null。 */
export function backgroundSnapshot(frame: InboundFrame): BackgroundTask[] | null {
  if (frame.type !== 'system' || frame.subtype !== 'background_tasks_changed' || !Array.isArray(frame.tasks)) return null;
  const tasks: BackgroundTask[] = [];
  for (const task of frame.tasks) {
    if (isRecord(task) && typeof task.task_id === 'string') {
      tasks.push(describeTask(task.task_id, task));
    }
  }
  return tasks;
}

type TaskOutcome = Extract<ProviderEvent, { type: 'background.ended' }>['outcome'];

/**
 * 后台任务的开始与结束（6.3.3：回合结束后仍有后台任务在上报时，靠它判断能不能回收）。
 * 录制样本：`task_started` 带描述；`task_updated` 的 patch.status 变成 completed；`task_notification` 是收尾通知。
 */
export function backgroundDelta(frame: InboundFrame):
  | { change: 'none' }
  | ({ change: 'started' } & BackgroundTask)
  | { change: 'ended'; taskId: string; outcome?: TaskOutcome } {
  if (frame.type !== 'system' || typeof frame.task_id !== 'string') return { change: 'none' };
  if (frame.subtype === 'task_started') {
    return { change: 'started', ...describeTask(frame.task_id, frame) };
  }
  if (frame.subtype === 'task_notification' || frame.subtype === 'task_updated') {
    const status = frame.subtype === 'task_updated' ? frame.patch?.status : frame.status;
    const taskId = frame.task_id;
    if (status === 'completed') return { change: 'ended', taskId };
    if (status === 'failed') return { change: 'ended', taskId, outcome: 'failed' };
    if (status === 'stopped' || status === 'cancelled' || status === 'canceled') {
      return { change: 'ended', taskId, outcome: 'interrupted' };
    }
    // 未识别的进度仍可能是非终态。只有确定是收尾通知时，才把结果记为未确认。
    if (frame.subtype === 'task_notification') return { change: 'ended', taskId, outcome: 'unconfirmed' };
  }
  return { change: 'none' };
}

/** 把字节流切成一行一帧。一行大得离谱时抛错：多半是对端坏了，不能无限攒下去。 */
export class LineSplitter {
  private pending = '';
  private readonly maxLineChars: number;

  constructor(maxLineChars: number) {
    this.maxLineChars = maxLineChars;
  }

  push(chunk: string): string[] {
    this.pending += chunk;
    const lines: string[] = [];
    let index = this.pending.indexOf('\n');
    while (index !== -1) {
      lines.push(this.pending.slice(0, index));
      this.pending = this.pending.slice(index + 1);
      index = this.pending.indexOf('\n');
    }
    if (this.pending.length > this.maxLineChars) {
      throw new Error(`提供方发来的一行超过 ${this.maxLineChars} 个字符`);
    }
    return lines;
  }

  /** 流结束时取出最后一行（可能没有换行）。没有内容时返回 null。 */
  flush(): string | null {
    const rest = this.pending;
    this.pending = '';
    return rest === '' ? null : rest;
  }
}
