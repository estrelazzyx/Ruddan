import type { EventEnvelope, ThreadEventPayload, TriggerRunState } from '@marina/contracts';
import { pendingCheckpoint } from '../orchestrator/turn-checkpoint.ts';
import type { TriggerRepository } from './repository.ts';

/** 每次运行及其每个后续步骤各有一个可持久核对的首条消息编号。 */
export const triggerSendId = (id: string) => 'rd-trigger-send-' + id;

/** 只追踪触发器提交的第一轮。人后来在同一对话里发的消息不会改写任务的结果。 */
export class TriggerProgress {
  private readonly repo: TriggerRepository;
  private readonly changed: () => void;
  private readonly active = new Set<string>();
  private readonly dirty = new Set<string>();
  private readonly unsubscribe;

  constructor(repo: TriggerRepository, changed: () => void) {
    this.repo = repo;
    this.changed = changed;
    this.unsubscribe = repo.core.subscribe(event => this.observe(event));
  }

  close() {
    this.active.clear();
    this.unsubscribe();
  }

  begin(thread: string) { this.active.add(thread); }
  forget(thread: string) { this.active.delete(thread); }

  private observe({ threadId, payload }: EventEnvelope) {
    if (!this.active.has(threadId) || this.dirty.has(threadId)) return;
    if (!(payload.type === 'error' && payload.responseUnconfirmed) &&
        !['thread.state', 'permission.request', 'question', 'inbox.resolved', 'turn.end', 'thread.archived',
          'session.exited', 'turn.started', 'message.delivery'].includes(payload.type)) return;
    this.dirty.add(threadId);
    queueMicrotask(() => {
      this.dirty.delete(threadId);
      if (!this.active.has(threadId)) return;
      try { this.sync(threadId); }
      catch { console.error('[ruddan] 未能更新任务进度，将在下次状态变化时重新核对'); }
    });
  }

  sync(thread: string, recovering = false) {
    const { db, core } = this.repo;
    const row = db.prepare(`SELECT id,cursor,state FROM trigger_runs WHERE threadId=? AND state IN ('running','waiting')`).get(thread);
    if (!row) return this.forget(thread);
    // 老版本只推进线程状态的游标，可能越过未确认的投递。恢复时按先后顺序重新读取首轮事实。
    const after = recovering ? 0 : Number(row.cursor);
    const firstMessage = triggerSendId(String(row.id));
    const events = db.prepare(`SELECT seq,payload FROM events WHERE stream_id=? AND seq>? AND
      json_extract(payload,'$.type') IN ('thread.state','permission.request','question','inbox.resolved',
      'turn.end','thread.archived','session.exited','turn.started','message.delivery','error') ORDER BY seq`).all(thread, after);
    if (!events.length) return;
    let state = row.state as TriggerRunState;
    let cursor = Number(row.cursor);
    for (const event of events) {
      const payload = JSON.parse(String(event.payload)) as ThreadEventPayload;
      cursor = Math.max(cursor, Number(event.seq));
      if (payload.type === 'error' && payload.responseUnconfirmed) {
        state = 'unconfirmed';
        break;
      }
      if (payload.type === 'message.delivery' && payload.messageId === firstMessage && payload.state !== 'sent') {
        state = payload.state === 'failed' ? 'failed' : 'unconfirmed';
        break;
      }
      if (payload.type === 'turn.end' && payload.reason !== 'completed') {
        state = payload.reason === 'error' ? 'failed' : payload.reason;
        break;
      }
      if (payload.type === 'thread.state') {
        if (payload.reason === 'turn:completed') { state = 'completed'; break; }
        if (payload.reason === 'recovered' || payload.reason === 'background:incomplete') { state = 'unconfirmed'; break; }
        if (payload.reason === 'checkpoint-failed') { state = 'waiting'; continue; }
        if (payload.status === 'failed' || payload.reason === 'provider:cancelled') { state = 'failed'; break; }
        if (payload.status === 'running' || payload.status === 'waiting') state = payload.status;
      }
      if (payload.type === 'permission.request' || payload.type === 'question') state = 'waiting';
      if (payload.type === 'inbox.resolved' && !core.store.listOpenInboxItems(thread).length) state = 'running';
      if (payload.type === 'turn.started' && payload.turnId !== '1') { state = 'unconfirmed'; break; }
      if (payload.type === 'session.exited' && pendingCheckpoint(core.store.db, thread)?.turnId === '1') continue;
      if (payload.type === 'session.exited' || payload.type === 'thread.archived') { state = 'failed'; break; }
    }
    db.prepare('UPDATE trigger_runs SET cursor=?,state=? WHERE threadId=?').run(cursor, state, thread);
    if (state !== 'running' && state !== 'waiting') this.forget(thread);
    if (state !== row.state) this.changed();
  }
}
