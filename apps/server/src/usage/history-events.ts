/** 只从正式的用量事件投影数字，不把消息、命令、目录或原始异常带出解析器。 */
import { redact } from '@marina/git-core';
import type { HistoryUsage } from './history.ts';

type Row = Record<string, unknown>;
type Usage = Pick<HistoryUsage, 'inputTokens' | 'outputTokens' | 'cachedTokens' | 'cacheWriteTokens' | 'cacheWrite1hTokens'>;
type Event = { key: string; value: HistoryUsage };
export const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function object(value: unknown): Row | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : null;
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function timestamp(value: unknown): number | null {
  if (typeof value === 'number') return count(value);
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  return count(Date.parse(value));
}

// 本地历史内容不可信。只输出形如官方模型名称的短标签，私有别名和自由文本统一归为 unknown。
function model(value: unknown): string {
  return typeof value === 'string' && value.length <= 96 && redact(value) === value &&
    /^(?:gpt|chatgpt|codex|o[1-9]|claude|opus|sonnet|haiku|(?:[a-z]{2}\.)?anthropic\.claude)(?:[-.][a-z0-9_]+)*$/i.test(value)
    ? value : 'unknown';
}

function session(value: unknown, fallback: string): string {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : fallback;
}

function usage(value: unknown, claude: boolean): Usage | null {
  const row = object(value);
  if (!row) return null;
  const input = count(row.input_tokens);
  const output = count(row.output_tokens);
  const cached = count((claude ? row.cache_read_input_tokens : row.cached_input_tokens) ?? 0);
  const writes = count((claude ? row.cache_creation_input_tokens : row.cache_write_input_tokens) ?? 0);
  if (input === null || output === null || cached === null || writes === null) return null;
  const hour = claude ? count(object(row.cache_creation)?.ephemeral_1h_input_tokens ?? 0) : 0;
  if (hour === null || hour > writes) return null;
  // Codex 的 input 已含缓存，Claude 与现有 provider-claude 适配器一致，三类输入相加。
  const total = claude ? input + cached + writes : input;
  if (!Number.isSafeInteger(total + output) || cached + writes > total) return null;
  return { inputTokens: total, outputTokens: output, ...(hour ? { cacheWrite1hTokens: hour } : {}),
    ...(cached ? { cachedTokens: cached } : {}), ...(writes ? { cacheWriteTokens: writes } : {}) };
}

function difference(total: Usage, previous: Usage | null, last: Usage | null): Usage {
  if (!previous) return last ?? total;
  const inputTokens = total.inputTokens - previous.inputTokens;
  const outputTokens = total.outputTokens - previous.outputTokens;
  if (inputTokens === 0 && outputTokens === 0) return { inputTokens: 0, outputTokens: 0 };
  const cached = (total.cachedTokens ?? 0) - (previous.cachedTokens ?? 0);
  const writes = (total.cacheWriteTokens ?? 0) - (previous.cacheWriteTokens ?? 0);
  // 会话恢复时计数器可能重新起算。优先使用本次的实际报告。
  if (inputTokens < 0 || outputTokens < 0 || cached < 0 || writes < 0 || cached + writes > inputTokens) return last ?? total;
  return { inputTokens, outputTokens,
    ...(cached ? { cachedTokens: cached } : {}), ...(writes ? { cacheWriteTokens: writes } : {}) };
}

function identifier(value: unknown) {
  return typeof value === 'string' && /^[a-z0-9_-]{1,128}$/i.test(value) ? value : null;
}

function claudeEvent(row: Row, id: string): Event | null | false {
  if (row.type !== 'assistant') return null;
  const message = object(row.message);
  if (!message?.usage || (message.role !== undefined && message.role !== 'assistant')) return null;
  const counts = usage(message.usage, true);
  const at = timestamp(row.timestamp);
  if (at === null || !counts) return false;
  if (!counts.inputTokens && !counts.outputTokens) return null;
  const sessionId = session(row.sessionId ?? row.session_id, id);
  // 一条回复的文本、工具块和最终用量可能共用 message.id。保留一次完整报告。
  const key = identifier(message.id) ?? identifier(row.requestId) ?? identifier(row.uuid) ??
    [sessionId, at, counts.inputTokens, counts.outputTokens].join(':');
  return { key, value: { ...counts, at, sessionId, model: model(message.model) } };
}

/** 每个文件一个解析器。null 是无关事件，false 是损坏的用量记录。 */
export function claudeHistory(id: string) {
  return (value: unknown): Event | null | false => {
    const row = object(value);
    return row ? claudeEvent(row, id) : false;
  };
}

export function codexHistory(id: string) {
  let currentModel = 'unknown';
  let previous: Usage | null = null;
  let recentDelta: string | undefined;
  let sessionId = id;
  let hasMeta = false;
  return (value: unknown): Event | null | false => {
    const row = object(value);
    if (!row) return false;
    const payload = object(row.payload);
    if (!payload) return null;
    if (row.type === 'session_meta' && !hasMeta) {
      hasMeta = true;
      sessionId = session(payload.id, id);
      currentModel = model(payload.model);
    } else if (row.type === 'turn_context') {
      currentModel = model(payload.model);
    }
    if (row.type !== 'event_msg' || payload.type !== 'token_count' || payload.info == null) return null;
    const info = object(payload.info);
    if (!info) return false;
    const total = usage(info.total_token_usage, false);
    const last = usage(info.last_token_usage, false);
    // 先对累计值做差，再按时间筛选。即便前一条在查询窗口之前，也不能把旧用量算到今天。
    const at = timestamp(row.timestamp);
    const counts = total ? difference(total, previous, last) : last;
    if (!counts) return false;
    const delta = !total ? [at, counts.inputTokens, counts.outputTokens].join(':') : undefined;
    if (delta && delta === recentDelta) return null;
    recentDelta = delta;
    // 同一会话可能交替写入总数和单次用量。单次用量也要推进基线。
    previous = total ?? {
      inputTokens: (previous?.inputTokens ?? 0) + counts.inputTokens,
      outputTokens: (previous?.outputTokens ?? 0) + counts.outputTokens,
      cachedTokens: (previous?.cachedTokens ?? 0) + (counts.cachedTokens ?? 0),
      cacheWriteTokens: (previous?.cacheWriteTokens ?? 0) + (counts.cacheWriteTokens ?? 0),
    };
    if (at === null) return false;
    if (!counts.inputTokens && !counts.outputTokens) return null;
    const key = [sessionId, at, total?.inputTokens ?? counts.inputTokens, total?.outputTokens ?? counts.outputTokens].join(':');
    const name = info.model ?? payload.model;
    return { key, value: { ...counts, at, sessionId, model: name == null ? currentModel : model(name) } };
  };
}
