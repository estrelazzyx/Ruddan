/** FR-PRV-06 / FR-INB-10。回合与后台任务可以在不同时间结束。 */
import type { ThreadEventPayload, ThreadSummary } from '@marina/contracts';
import type { ProviderEvent } from '@marina/provider-core';
import { activityTitle } from '../activity/display.ts';
import type { Db } from '../db.ts';
import type { Core, Sink } from './core.ts';

type Start = Extract<ProviderEvent, { type: 'background.started' }>;
type Outcome = Extract<ThreadEventPayload, { type: 'background.ended' }>['outcome'];

/** 只在未结束期间持有提供方自己的编号。对外用起始事件的序号关联，重用编号也不混淆。 */
export function initBackground(db: Db) {
  db.ensureSchema('delegation-holds', [`
    CREATE TABLE delegation_holds (task TEXT PRIMARY KEY, parent TEXT NOT NULL REFERENCES threads(id), seq INTEGER NOT NULL);
    CREATE INDEX delegation_active ON delegation_holds(parent);
  `, `
    CREATE TABLE delegation_issues(task TEXT PRIMARY KEY, parent TEXT NOT NULL REFERENCES threads(id), turn INTEGER NOT NULL);
    CREATE INDEX delegation_incomplete ON delegation_issues(parent,turn);
  `]);
  db.ensureSchema('provider-background', [
    'CREATE TABLE provider_tasks (' +
      'thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,' +
      'source_id TEXT NOT NULL, start_seq INTEGER NOT NULL, attached INTEGER NOT NULL,' +
      'PRIMARY KEY(thread_id,source_id)) WITHOUT ROWID;' +
    'CREATE TABLE provider_task_issues (' +
      'thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, turn INTEGER NOT NULL);',
  ]);
}

export function pendingBackground(db: Db): Set<string> {
  return new Set(db.raw.prepare('SELECT DISTINCT thread_id FROM provider_tasks').all().map(row => String(row.thread_id)));
}

export function backgroundReason(db: Db, id: string): 'background:running' | 'background:incomplete' | 'turn:completed' {
  if (db.raw.prepare('SELECT 1 FROM provider_tasks WHERE thread_id=? UNION ALL SELECT 1 FROM delegation_holds WHERE parent=? LIMIT 1')
      .get(id, id)) return 'background:running';
  return db.raw.prepare('SELECT 1 FROM provider_task_issues i JOIN threads t ON t.id=i.thread_id ' +
    'WHERE i.thread_id=? AND i.turn=t.turn_count UNION ALL ' +
    'SELECT 1 FROM delegation_issues i JOIN threads t ON t.id=i.parent ' +
    'WHERE i.parent=? AND i.turn=t.turn_count LIMIT 1').get(id,id) ? 'background:incomplete' : 'turn:completed';
}

export function beginBackground(db: Db, thread: ThreadSummary, sink: Sink, event: Start) {
  const id = thread.id;
  if (thread.isArchived || !event.taskId ||
      db.raw.prepare('SELECT 1 FROM provider_tasks WHERE thread_id=? AND source_id=?').get(id, event.taskId)) return;
  const name = event.name && event.name !== event.taskId ? activityTitle(event.name) : null;
  const start = sink.add(id, { type: 'background.started', name, ...(event.nativeAgent === true && { nativeAgent: true }) });
  db.raw.prepare('INSERT INTO provider_tasks(thread_id,source_id,start_seq,attached) VALUES (?,?,?,?)')
    .run(id, event.taskId, start.seq, event.scope === 'turn' ? 1 : 0);
  // 有的提供方在主回合结束后才报告任务开始。撤下过早的审查卡，禁止闲置回收。
  if (thread.statusReason === 'turn:completed' || thread.statusReason?.startsWith('verify:')) {
    sink.setState(id, 'idle', 'background:running');
  }
}

function recordEnd(db: Db, id: string, sink: Sink, seq: number, outcome: Outcome) {
  // 回放页可能只有结束事件。复用已经公开的字段，不传驱动内部会话号、提示词或子会话正文。
  const native = db.raw.prepare("SELECT at, json_extract(payload, '$.name') AS name FROM events " +
    "WHERE stream_id=? AND seq=? AND json_extract(payload, '$.nativeAgent')=1").get(id, seq);
  sink.add(id, { type: 'background.ended', startedSeq: seq, outcome,
    ...(native ? { nativeAgent: { name: typeof native.name === 'string' ? native.name : null, startedAt: Number(native.at) } } : {}) });
  // 同轮其他任务后来顺利结束，也不能抹掉之前的异常。新回合按自己的编号结算。
  if (outcome !== 'ended') db.raw.prepare('INSERT OR REPLACE INTO provider_task_issues(thread_id,turn) ' +
    'SELECT id,turn_count FROM threads WHERE id=?').run(id);
}

export function endBackground(db: Db, thread: ThreadSummary, sink: Sink, taskId: string, outcome: Outcome = 'ended') {
  const id = thread.id;
  const row = db.raw.prepare('DELETE FROM provider_tasks WHERE thread_id=? AND source_id=? RETURNING start_seq').get(id, taskId);
  if (!row) return;
  recordEnd(db, id, sink, Number(row.start_seq), outcome);
  if (thread.statusReason !== 'background:running' || thread.isArchived) return;
  const reason = backgroundReason(db, id);
  if (reason !== 'background:running') sink.setState(id, 'idle', reason);
}

/** 依附本轮的工作在回合内结算。独立的任务还可能继续上报，直到任务结束或会话退出。 */
export function closeBackground(db: Db, id: string, sink: Sink, scope: 'turn' | 'all') {
  const rows = db.raw.prepare('DELETE FROM provider_tasks WHERE thread_id=?' +
    (scope === 'turn' ? ' AND attached=1' : '') + ' RETURNING start_seq').all(id);
  for (const seq of rows.map(row => Number(row.start_seq)).sort((a, b) => a - b)) {
    recordEnd(db, id, sink, seq, 'unconfirmed');
  }
}

/** 事务提交后再读活跃任务集合，此时已包含同批次内刚结束的任务。 */
export function restartWhenFree(core: Core, id: string, sink: Sink) {
  if (!core.restartPending(id)) return;
  sink.after.push(() => {
    if (!core.restartPending(id) || core.hasBackground(id)) return;
    const thread = core.store.getThread(id);
    if (!thread || thread.isArchived || thread.status === 'running' || thread.status === 'waiting') return;
    core.endSession(id, 'restart:mode-change');
  });
}
