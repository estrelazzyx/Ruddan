import type { EventPayload } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { Sink } from './core.ts';

type Started = Extract<EventPayload, { type: 'tool.call' }>;
type Closed = Extract<EventPayload, { type: 'tool.closed' }>;

/** FR-PRV-06。复用活动索引里的未决调用。收尾与退出、回合结论等信号一起提交。 */
export function closeTools(db: Db, id: string, sink: Sink, reason: Closed['reason']) {
  const rows = db.raw.prepare(
    'SELECT pending_id FROM activity_calls INDEXED BY activity_pending WHERE stream_id=? AND pending_id IS NOT NULL ORDER BY seq'
  ).all(id);
  for (const row of rows) sink.add(id, { type: 'tool.closed', callId: String(row.pending_id), reason });
}

export function closeTool(db: Db, id: string, sink: Sink, event: Closed) {
  if (db.raw.prepare('SELECT 1 FROM activity_calls WHERE stream_id=? AND pending_id=?').get(id, event.callId)) {
    sink.add(id, { type: 'tool.closed', callId: event.callId, reason: event.reason });
  }
}

export function startTool(db: Db, id: string, sink: Sink, event: Started) {
  const row = db.raw.prepare(
    'SELECT e.payload FROM activity_calls a JOIN events e ON (a.stream_id,a.seq)=(e.stream_id,e.seq) ' +
    'WHERE a.stream_id=? AND a.pending_id=?'
  ).get(id, event.callId);
  if (row) {
    // 同一帧重播不新增卡片。若在未拿到结果时复用编号，给前一项留下明确的边界。
    const current = JSON.parse(String(row.payload)) as Started;
    if (current.name === event.name && current.input === event.input && current.summary === event.summary) return;
    sink.add(id, { type: 'tool.closed', callId: event.callId, reason: 'replaced' });
  }
  sink.add(id, event);
}
