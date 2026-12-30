import type { ThreadEventPayload } from '@marina/contracts';
import type { Db } from '../db.ts';
import { planHandoff } from './context.ts';
import type { HandoffActivity, HandoffMessage, HandoffPlan } from './types.ts';

interface Range { start: number; end: number; parent?: Range }

/**
 * 事件流保留所有分支，转移时只展开当前路径。备份指向切换前整条路径，
 * 不能仅照最后一次回滚的序号裁剪，否则撤销回滚会混进后来分支上的消息。
 */
function activeRanges(db: Db, id: string, last: number): Range[] {
  const saved = new Map<string, Range>();
  let start = 1;
  let parent: Range | undefined;
  for (const row of db.raw.prepare(
    "SELECT seq,payload FROM events WHERE stream_id=? AND seq<=? AND (payload GLOB '{\"type\":\"checkpoint.*' " +
    "OR payload GLOB '{\"type\":\"thread.providerChanged\",*') ORDER BY seq"
  ).iterate(id, last)) {
    const event = JSON.parse(String(row.payload)) as ThreadEventPayload;
    const seq = Number(row.seq);
    if (event.type === 'checkpoint.saved') saved.set(event.checkpointId, { start, end: seq, parent });
    if (event.type === 'checkpoint.reverted') {
      saved.set(event.backupId, { start, end: seq - 1, parent });
      parent = saved.get(event.checkpointId);
      start = seq + 1;
    }
    // 用户明确从空会话开始后，下一次转移也不自动带回此前的消息。
    if (event.type === 'thread.providerChanged' && event.history === 'none') {
      start = seq + 1;
      parent = undefined;
    }
  }
  const ranges: Range[] = [];
  for (let part: Range | undefined = { start, end: last, parent }; part; part = part.parent) ranges.push(part);
  return ranges.reverse();
}

/** 取已送达的用户正文和助手文字，工具只取结果摘要。排除审批答复、附件正文、命令输入和原始输出。 */
export function transferPlan(db: Db, id: string, last: number, maxChars: number): HandoffPlan {
  const sent = new Set<string>();
  for (const row of db.raw.prepare(
    "SELECT payload FROM events WHERE stream_id=? AND seq<=? AND payload GLOB '{\"type\":\"message.delivery\",*'"
  ).iterate(id, last)) {
    const event = JSON.parse(String(row.payload)) as ThreadEventPayload;
    if (event.type === 'message.delivery' && event.state === 'sent') sent.add(event.messageId);
  }
  const messages: HandoffMessage[] = [];
  const activities: HandoffActivity[] = [];
  let original: HandoffMessage | undefined;
  let dropped = 0;
  let chars = 0;
  let assistant: HandoffMessage | undefined;
  const append = (message: HandoffMessage) => {
    if (!original && message.role === 'user') {
      original = message;
      return;
    }
    messages.push(message);
    chars += message.text.length;
    // 保留原始请求与预算里可能放得下的最近记录，避免把整个长线程常驻在内存中。
    // 至少留下最后一轮问答，便于超长回复和对应的短请求一起节选。
    while (messages.length > 2 && (chars > 2 * maxChars || messages.length > 4096)) {
      chars -= messages.shift()!.text.length;
      dropped++;
    }
  };
  const flush = () => {
    if (assistant?.text) append(assistant);
    assistant = undefined;
  };
  const read = db.raw.prepare(
    "SELECT seq,payload FROM events WHERE stream_id=? AND seq BETWEEN ? AND ? AND (" +
    "payload GLOB '{\"type\":\"text.delta\",*' OR payload GLOB '{\"type\":\"user.message\",*' " +
    "OR payload GLOB '{\"type\":\"tool.result\",*' OR payload GLOB '{\"type\":\"turn.end\",*') ORDER BY seq"
  );
  for (const range of activeRanges(db, id, last)) {
    for (const row of read.iterate(id, range.start, range.end)) {
      const event = JSON.parse(String(row.payload)) as ThreadEventPayload;
      if (event.type === 'text.delta') {
        assistant ??= { role: 'assistant', id: 'a-' + row.seq, text: '' };
        assistant.originalLength = (assistant.originalLength ?? 0) + event.text.length;
        assistant.text += event.text;
        // 间歇性压掉中间部分，保留真实末尾。不能在超长输出时每个增量都搬运整个缓冲区。
        if (assistant.text.length > maxChars * 3) {
          assistant.text = assistant.text.slice(0, maxChars) + assistant.text.slice(-maxChars);
        }
      } else if (event.type === 'user.message' && event.followUp !== 'response' && sent.has(event.messageId)) {
        flush();
        append({ role: 'user', id: event.messageId, text: event.text });
      } else if (event.type === 'turn.end') {
        flush();
      } else if (event.type === 'tool.result' && event.summary.trim()) {
        activities.push({ id: String(row.seq), name: event.ok ? 'Completed' : 'Failed', key: true,
          summary: event.summary.slice(0, 241) });
        if (activities.length > 12) activities.shift();
      }
    }
    flush();
  }
  if (original) messages.unshift(original);
  const plan = planHandoff({
    transcript: { messages, activities }, currentMessage: '', targetResumesNatively: false, budget: { maxChars },
  });
  if (plan.stats) plan.stats.droppedMessages += dropped;
  return plan;
}
