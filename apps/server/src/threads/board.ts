import { createHash } from 'node:crypto';
import {
  BOARD_LANES, RpcError, type BoardCard, type BoardLane, type BoardReason,
  type DelegationState, type MoveBoardCard, type ThreadBoardView, type ThreadStatus,
} from '@marina/contracts';
import type { Db } from '../db.ts';

type Row = {
  id: string; state: ThreadStatus; state_reason: string | null; turn_count: number;
  pr: string | null; plan: string | null; requests: number;
  placement: string | null; position: number | null; basis: string | null;
  source: string | null; parent: string | null; task: string | null; child: string | null;
  taskState: DelegationState | null; children: number;
  linkCount: number | null; unchecked: number | null; stopRequests: number | null;
};

// 只读状态，不取消息、令牌、环境变量、命令、任务输入或结果。所有卡片共用一次查询。
const listing = `
  WITH active AS (
    SELECT parent, COUNT(*) n FROM delegated_tasks
    WHERE json_extract(data,'$.task.state') IN ('starting','running','waiting','stopping','unknown')
    GROUP BY parent
  ), links AS (
    SELECT parent, COUNT(*) AS total,
      SUM(json_extract(data,'$.state') IN ('unverified','stopRequested')) AS unchecked,
      SUM(json_extract(data,'$.state')='stopRequested') AS stopRequests
    FROM delegation_links GROUP BY parent
  ), waiting AS (
    SELECT thread_id, COUNT(*) n FROM inbox_items WHERE resolved_at IS NULL GROUP BY thread_id
  )
  SELECT t.id,t.state,t.state_reason,t.turn_count,
    json_extract(p.pr,'$.state') pr, CASE WHEN w.ready IN (1,2) THEN w.plan_id END plan,
    coalesce(i.n,0) requests, b.placement,b.position,b.basis,
    m.source,d.parent,d.id task,d.child,json_extract(d.data,'$.task.state') taskState,
    coalesce(a.n,0) children, l.total AS linkCount, l.unchecked, l.stopRequests
  FROM threads t
  LEFT JOIN thread_pr p ON p.thread_id=t.id
  LEFT JOIN thread_work w ON w.thread=t.id
  LEFT JOIN managed_agents m ON m.thread=t.id
  LEFT JOIN delegated_tasks d ON m.source='delegation' AND d.id=m.owner
  LEFT JOIN active a ON a.parent=t.id
  LEFT JOIN links l ON l.parent=t.id
  LEFT JOIN waiting i ON i.thread_id=t.id
  LEFT JOIN thread_positions b ON b.thread=t.id
  WHERE t.archived=? ORDER BY t.created_at DESC,t.id`;

function classify(r: Row): [BoardLane, BoardReason] {
  if (r.requests) return ['review','attention'];
  const task = r.child === r.id ? r.taskState : null;
  // 远端是否已收到或执行，来源看板不能猜测，停止请求也不是退出证据。
  if (task === 'unknown' || r.stopRequests) return ['review','uncertain'];
  if (r.state === 'waiting' || task === 'waiting') return ['review','blocked'];
  if (r.state === 'running' || task === 'starting' || task === 'running' || task === 'stopping') return ['doing','active'];
  if (r.state_reason === 'verify:running') return ['doing','checking'];
  if (r.plan) return ['review','plan'];
  if (r.state === 'failed' || task === 'failed' || task === 'circuitOpen') return ['todo','failed'];
  if (r.unchecked) return ['review','uncertain'];
  if (r.children) return ['doing','delegating'];
  if (r.state_reason === 'background:running') return ['doing','active'];
  if (r.pr === 'merged') return ['merged','merged'];
  if (r.state === 'ready' && r.state_reason === 'verify:passed') return ['ready','verified'];
  if (r.state === 'readyUnverified' || r.state === 'ready') return ['review','unverified'];
  if (r.pr === 'open') return ['review','openPr'];
  if (task === 'completed' || r.state_reason === 'turn:completed') return ['review','done'];
  return ['todo','idle'];
}

type Entry = { card: BoardCard; basis: string; position: number };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const finalLane = (lane: BoardLane) => lane === 'ready' || lane === 'merged';

function project(row: Row): Entry {
  const [automatic, reason] = classify(row);
  // 下一轮、计划、审批或委派状态变化后，旧的手动安排不覆盖新事实。
  const basis = digest([row.turn_count,row.state,row.state_reason,row.pr,row.plan,row.requests,
    row.taskState,row.child,row.children,automatic,reason,
    // 没有关联的旧卡片保留原来的排序依据，登记、停止、核对均令旧拖动失效。
    ...(row.linkCount ? [row.linkCount,row.unchecked,row.stopRequests] : [])]);
  const current = row.basis === basis;
  const lane = current && row.placement ? row.placement as BoardLane : automatic;
  const card: BoardCard = {
    threadId: row.id, automatic, lane, reason,
    ...(row.source === 'im' ? { bot:true } : {}),
    ...(row.children ? { activeChildren: row.children } : {}),
    ...(row.parent && row.task && row.taskState ? { delegation: {
      parentThreadId: row.parent, taskId: row.task, state: row.taskState,
      ...(row.child !== row.id ? { previous: true } : {}),
    } } : {}),
  };
  return { card, basis, position: current && row.position !== null ? row.position : Infinity };
}

/** 单独保存用户的排序。移动卡片永远不占用线程事件序号，不唤醒会话。 */
export class ThreadBoard {
  private readonly db: Db;
  private readonly listeners = new Set<() => void>();
  private initialized = false;
  constructor(db: Db) { this.db = db; }

  private ensure() {
    if (this.initialized) return;
    this.db.ensureSchema('thread-board', [`
      CREATE TABLE thread_positions(
        thread TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        placement TEXT NOT NULL, position INTEGER NOT NULL, basis TEXT NOT NULL
      );
      CREATE TABLE thread_movements(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
      CREATE TRIGGER clear_thread_position AFTER UPDATE OF archived,state,state_reason,turn_count ON threads
        WHEN OLD.archived<>NEW.archived OR OLD.state<>NEW.state OR OLD.state_reason IS NOT NEW.state_reason
          OR OLD.turn_count<>NEW.turn_count
        BEGIN DELETE FROM thread_positions WHERE thread=NEW.id; END;
    `]);
    this.initialized = true;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  invalidate() {
    if (this.initialized) for (const listener of this.listeners) listener();
  }

  private read(archived: boolean) {
    const rows = this.db.raw.prepare(listing).all(archived ? 1 : 0) as unknown as Row[];
    const entries = rows.map(project).sort((a,b) => BOARD_LANES.indexOf(a.card.lane) - BOARD_LANES.indexOf(b.card.lane) ||
      a.position - b.position);
    const serial = this.db.raw.prepare('SELECT max(rowid) serial FROM thread_movements').get()?.serial;
    const version = digest([archived, serial, entries.map(({card,basis})=>[card.threadId,card.lane,basis])]);
    return { entries, view: { version, cards: entries.map(e => e.card) } };
  }

  list(archived = false): ThreadBoardView {
    this.ensure();
    return this.read(archived).view;
  }

  move(input: MoveBoardCard): ThreadBoardView {
    this.ensure();
    const { commandId, threadId, lane, expectedVersion, beforeThreadId } = input;
    const fingerprint = digest([threadId, lane, expectedVersion, beforeThreadId]);
    const sql = this.db.raw;
    const changed = this.db.transaction(() => {
      const old = sql.prepare('SELECT fingerprint FROM thread_movements WHERE id=?').get(commandId);
      if (old) {
        if (old.fingerprint !== fingerprint) throw new RpcError('conflict','同一操作不能用于不同的移动');
        return false;
      }
      const { entries, view } = this.read(false);
      if (view.version !== expectedVersion) throw new RpcError('conflict','看板已更新，请核对后重试');
      const item = entries.find(e => e.card.threadId === threadId);
      if (!item) throw new RpcError('not_found','对话不存在或已归档');
      if (lane === 'auto') {
        if (beforeThreadId) throw new RpcError('invalid_params','自动排列不能指定插入位置');
        sql.prepare('DELETE FROM thread_positions WHERE thread=?').run(threadId);
      } else {
        if (lane !== item.card.automatic && (finalLane(lane) || finalLane(item.card.automatic))) {
          throw new RpcError('conflict','已就绪和已合并取决于验证和合并状态，只能在列内排序');
        }
        const group = entries.filter(e => e.card.lane === lane && e !== item);
        const index = beforeThreadId ? group.findIndex(e => e.card.threadId === beforeThreadId) : group.length;
        if (index < 0) throw new RpcError('invalid_params','目标卡片不在该列');
        group.splice(index,0,item);
        const save = sql.prepare(`INSERT INTO thread_positions(thread,placement,position,basis) VALUES(?,?,?,?)
          ON CONFLICT(thread) DO UPDATE SET placement=excluded.placement,position=excluded.position,basis=excluded.basis
          WHERE placement<>excluded.placement OR position<>excluded.position OR basis<>excluded.basis`);
        group.forEach((e,i) => save.run(e.card.threadId,lane,i,e.basis));
      }
      sql.prepare('INSERT INTO thread_movements(id,fingerprint) VALUES(?,?)').run(commandId,fingerprint);
      return true;
    });
    if (changed) this.invalidate();
    return this.read(false).view;
  }
}
