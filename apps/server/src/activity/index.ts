/** FR-OPS-05 只存对原始事件的引用。所有数据都在写事件的事务中投影，翻页不读无关对话。 */
import { RpcError, type ActivityCursor, type ActivityEntry, type ActivityPage, type EventPayload } from '@marina/contracts';
import type { Db } from '../db.ts';
import { invalid, optionalInt, optionalText, recordOf, textOf } from '../params.ts';
import type { AppContext, Connection } from '../rpc.ts';
import { activityDisplay, activityTitle } from './display.ts';

const schema = `
  CREATE TABLE activity_calls (
    stream_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('tool','command')),
    pending_id TEXT,
    result_seq INTEGER,
    PRIMARY KEY(stream_id,seq),
    FOREIGN KEY(stream_id,seq) REFERENCES events(stream_id,seq) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX activity_pending ON activity_calls(stream_id,pending_id) WHERE pending_id IS NOT NULL;
  CREATE INDEX activity_recent ON activity_calls(at DESC,stream_id DESC,seq DESC);
  CREATE INDEX activity_kind ON activity_calls(kind,at DESC,stream_id DESC,seq DESC);
  CREATE INDEX activity_thread ON activity_calls(stream_id,at DESC,seq DESC);
`;

/** 同一工具标识可在后续轮次再次使用。丢失结果的旧调用不能拿新调用的结果补齐。 */
export function indexActivity(db: Db, threadId: string, seq: number, at: number, event: EventPayload) {
  switch (event.type) {
    case 'tool.call': {
      const key = event.callId || null;
      if (key) db.raw.prepare('UPDATE activity_calls SET pending_id=NULL WHERE stream_id=? AND pending_id=?').run(threadId, key);
      db.raw.prepare('INSERT INTO activity_calls(stream_id,seq,at,kind,pending_id) VALUES(?,?,?,?,?)')
        .run(threadId, seq, at, activityDisplay(event).kind, key);
      break;
    }
    case 'tool.result':
      db.raw.prepare('UPDATE activity_calls SET result_seq=?,pending_id=NULL WHERE stream_id=? AND pending_id=?')
        .run(seq, threadId, event.callId);
      break;
    case 'tool.closed':
      db.raw.prepare('UPDATE activity_calls SET pending_id=NULL WHERE stream_id=? AND pending_id=?')
        .run(threadId, event.callId);
      break;
    case 'turn.started':
    case 'turn.end':
    case 'session.started':
    case 'session.exited':
      db.raw.prepare('UPDATE activity_calls SET pending_id=NULL WHERE stream_id=? AND pending_id IS NOT NULL').run(threadId);
      break;
  }
}

export function initActivity(db: Db) {
  db.ensureSchema('activity', [schema, () => {
    const rows = db.raw.prepare(`SELECT stream_id,seq,at,payload FROM events
      WHERE json_extract(payload,'$.type') IN ('tool.call','tool.result','tool.closed','turn.started','turn.end','session.started','session.exited')
      ORDER BY stream_id,seq`);
    for (const row of rows.iterate()) {
      indexActivity(db, String(row.stream_id), Number(row.seq), Number(row.at), JSON.parse(String(row.payload)));
    }
  }]);
}

function checked(value: unknown, keys: string[]) {
  const p = recordOf(value);
  if (Object.keys(p).some(k => !keys.includes(k))) invalid('未知的活动日志参数');
  return p;
}

const MAX_DATE = 8_640_000_000_000_000;
function cursor(value: unknown): ActivityCursor {
  const p = checked(value, ['at', 'threadId', 'seq']);
  const at = optionalInt(p, 'at', 0, MAX_DATE);
  const seq = optionalInt(p, 'seq', 1, Number.MAX_SAFE_INTEGER);
  if (at === undefined || seq === undefined) invalid('分页位置不完整');
  return { at, seq, threadId: textOf(p, 'threadId') };
}

type Result = Pick<Extract<EventPayload, { type: 'tool.result' }>, 'ok' | 'durationMs'>;
function completion(start: number, at: number, result: Result | null, pending: boolean): Pick<ActivityEntry, 'durationMs' | 'durationSource' | 'status'> {
  if (!result) return { durationMs: null, durationSource: null, status: pending ? 'pending' : 'unknown' };
  const status = result.ok ? 'ok' : 'failed';
  if (typeof result.durationMs === 'number' && result.durationMs >= 0 && Number.isFinite(result.durationMs)) {
    return { status, durationMs: result.durationMs, durationSource: 'reported' };
  }
  if (at >= start) return { status, durationMs: at - start, durationSource: 'observed' };
  return { status, durationMs: null, durationSource: null };
}

export function listActivity(ctx: AppContext, conn: Connection, value: unknown): ActivityPage {
  const p = checked(value, ['threadId', 'limit', 'since', 'before', 'kind']);
  const limit = optionalInt(p, 'limit', 1, 100) ?? 30;
  const since = optionalInt(p, 'since', 0, MAX_DATE) ?? 0;
  const requested = optionalText(p, 'threadId');
  const before = p.before === undefined ? null : cursor(p.before);
  if (p.kind !== undefined && p.kind !== 'command' && p.kind !== 'tool') invalid('活动类别无效');
  const guest = conn.restrictToThread;
  if (guest !== undefined && ((requested !== undefined && requested !== guest) || (before && before.threadId !== guest))) {
    throw new RpcError('unauthorized', '访客链接只能查看被分享线程的活动');
  }
  const threadId = guest ?? requested;
  if (threadId !== undefined && before && threadId !== before.threadId) invalid('分页位置与所选线程不一致');
  const clauses = ['a.at>=?'];
  const args: (string | number)[] = [since];
  if (threadId !== undefined) {
    clauses.push('a.stream_id=?');
    args.push(threadId);
  }
  if (p.kind !== undefined) {
    clauses.push('a.kind=?');
    args.push(p.kind);
  }
  if (before) {
    clauses.push('(a.at,a.stream_id,a.seq)<(?,?,?)');
    args.push(before.at, before.threadId, before.seq);
  }
  const db = ctx.orchestrator.store.db;
  // 即使工具输出很长，也只读取状态与耗时，避免把输出重新装进响应。
  const rows = db.raw.prepare(`SELECT a.stream_id,a.seq,a.at,a.pending_id IS NOT NULL AS pending,t.title,t.state,
      c.payload,r.at AS finished,json_extract(r.payload,'$.ok') AS ok,json_extract(r.payload,'$.durationMs') AS elapsed
    FROM activity_calls a JOIN events c ON c.stream_id=a.stream_id AND c.seq=a.seq
      JOIN threads t ON t.id=a.stream_id
      LEFT JOIN events r ON r.stream_id=a.stream_id AND r.seq=a.result_seq
    WHERE ${clauses.join(' AND ')} ORDER BY a.at DESC,a.stream_id DESC,a.seq DESC LIMIT ?`).all(...args, limit + 1);
  const items = rows.slice(0, limit).map(row => {
    const at = Number(row.at);
    const result: Result | null = row.finished === null ? null : {
      ok: row.ok === 1,
      durationMs: typeof row.elapsed === 'number' ? row.elapsed : null,
    };
    const pending = row.pending === 1 && (row.state === 'running' || row.state === 'waiting');
    return {
      threadId: String(row.stream_id), seq: Number(row.seq), at, threadTitle: activityTitle(String(row.title)),
      ...activityDisplay(JSON.parse(String(row.payload))), ...completion(at, Number(row.finished), result, pending),
    };
  });
  const last = items.at(-1);
  const next = last && rows.length > limit ? { threadId: last.threadId, at: last.at, seq: last.seq } : null;
  return { items, next };
}
