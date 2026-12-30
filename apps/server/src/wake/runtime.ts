/** FR-INB-10。主机保存等待、判断完成和产生待办。到期不会向提供方写入内容。 */
import type { EventEnvelope, ThreadSummary, ThreadWait, WaitingFor } from '@marina/contracts';
import { Sink, isTerminal, type Core } from '../orchestrator/core.ts';
import { workspaceHeld } from '../workspace/usage.ts';
import { restoreAfterWait } from './restore.ts';
import { WakeManager, type Wake, type WaitRecord } from './waiting.ts';
import type { Blocker } from './completion.ts';

export const manualWait = (thread: ThreadSummary) => thread.status === 'waiting' &&
  (thread.statusReason === 'wait:timer' || thread.statusReason === 'wait:thread');

function unavailable(t: ThreadSummary) {
  return t.isArchived || t.status === 'failed' || ['turn:interrupted', 'turn:error', 'recovered',
    'background:incomplete', 'provider:cancelled'].includes(t.statusReason ?? '');
}

function reviewable(t: ThreadSummary) {
  return t.statusReason === 'turn:completed' || t.statusReason === 'background:running' ||
    t.statusReason?.startsWith('verify:') === true;
}

export class ThreadWaits {
  private readonly core: Core;
  private readonly manager: WakeManager;
  private readonly publish: (events: EventEnvelope[]) => void;
  private readonly prUpdate: () => void;
  private batch?: Sink;
  private closed = false;

  constructor(core: Core, publish: (events: EventEnvelope[]) => void, prUpdate: () => void = () => {}) {
    this.prUpdate = prUpdate;
    this.core = core;
    this.publish = publish;
    this.manager = new WakeManager({
      db: core.store.db, now: () => core.now(),
      escalate: input => core.modules.inbox.raise(input, core.now()),
      onWake: wake => this.remind(wake),
      setTimer: (fn, delay) => {
        const handle = setTimeout(() => {
          if (!this.closed) this.publish(this.write(fn));
        }, delay);
        handle.unref();
        return () => clearTimeout(handle);
      },
    });
  }

  close() {
    this.closed = true;
    this.manager.close();
  }

  tick() {
    if (!this.closed) this.publish(this.write(() => this.manager.tick()));
  }

  /** 所有摘要共用这一次查询。另一线程的标识只在非访客读取详情时单独给出。 */
  summaries(): Map<string, WaitingFor> {
    return new Map(this.manager.listWaiting().map(({ threadId, reason, source }) =>
      [threadId, { reason, wakeSource: source?.kind ?? null, ...(source?.kind === 'timer' ? { dueAt: source.dueAt } : {}) }]));
  }

  target(id: string) {
    const source = this.manager.waiting(id)?.source;
    return source?.kind === 'thread' ? source.threadId : undefined;
  }

  /** 只保留人明确指定的持久等待。提供方的审批和提问仍按会话退出规则收尾。 */
  durable(thread: ThreadSummary) {
    if (!manualWait(thread) || thread.isArchived) return false;
    const source = this.manager.waiting(thread.id)?.source;
    return source && (source.kind === 'thread' || source.kind === 'timer') && thread.statusReason === 'wait:' + source.kind;
  }

  /** 和命令回执、线程状态同一事务。拒绝旧页面覆盖新状态，也拒绝直接和间接自等。 */
  change(thread: ThreadSummary, input: ThreadWait, sink: Sink): string | null {
    const { id } = thread;
    if (thread.isArchived || thread.lastSeq !== input.expectedLastSeq) return '线程已有变化，请刷新后再操作';
    const source = input.source;
    if (!source) {
      if (!manualWait(thread)) return '当前没有可以取消的等待';
      this.manager.noteTurnStart(id);
      restoreAfterWait(this.core.store.db, sink, id, 'cancelled');
      return null;
    }
    if (!['idle', 'ready', 'readyUnverified'].includes(thread.status) || isTerminal(this.core.capabilities(thread.driverId)) ||
        this.core.hasBackground(id) || workspaceHeld(this.core, id) || this.core.restartPending(id) ||
        this.core.modules.threads.queue.pending(id).length ||
        this.core.store.listOpenInboxItems(id).length || this.hasOpenPr(id)) {
      return '请先处理当前任务、待办和未关闭的 PR';
    }
    if (source.kind === 'timer') {
      if (source.dueAt <= sink.at) return '请选择将来的提醒时间';
    } else {
      const target = this.core.store.getThread(source.threadId);
      if (!target || unavailable(target) || isTerminal(this.core.capabilities(target.driverId)) ||
          this.lost(target, this.manager.waiting(target.id))) return '目标线程不存在或已停止';
      if (reviewable(target) && !this.hasOpenPr(target.id) && !this.core.hasBackground(target.id)) return '目标线程已经可以审查';
      const seen = new Set([id]);
      for (let current: string | undefined = target.id; current; current = this.target(current)) {
        if (seen.has(current)) return '这些线程不能相互等待';
        seen.add(current);
      }
    }
    this.manager.noteTurnStart(id);
    this.core.modules.inbox.resolveThread(id, 'waiting-again');
    const reason = 'wait:' + source.kind;
    this.manager.beginWaiting(id, { reason, source });
    sink.setState(id, 'waiting', reason);
    return null;
  }

  /** 仅在状态改变后对账，流式文本不查询数据库。使用事务结束时的最终状态，避免唤醒已在排下一轮的线程。 */
  observe(events: EventEnvelope[]): EventEnvelope[] {
    if (this.closed) return [];
    const ids = new Set<string>();
    for (const { threadId, payload } of events) {
      if (payload.type === 'thread.state' || payload.type === 'thread.archived' || payload.type === 'thread.unarchived') {
        ids.add(threadId);
      }
    }
    return ids.size ? this.write(() => { for (const id of ids) this.sync(id); }) : [];
  }

  /** 在所有 PR 写入入口调用，包含人工刷新、监视和合并。 */
  prChanged(id: string) {
    if (this.closed) return;
    const events = this.write(() => {
      const before = this.manager.waiting(id)?.reason;
      this.sync(id);
      if (before !== this.manager.waiting(id)?.reason) this.batch!.add(id, { type: 'thread.waitChanged' });
    });
    if (events.length) this.publish(events);
    this.prUpdate();
  }

  recover() {
    this.publish(this.write(() => {
      const ids = new Set<string>();
      for (const record of this.manager.listWaiting()) {
        ids.add(record.threadId);
        if (record.source?.kind === 'thread') ids.add(record.source.threadId);
      }
      for (const row of this.core.store.db.raw.prepare('SELECT thread_id FROM thread_pr').all()) ids.add(String(row.thread_id));
      for (const id of ids) this.sync(id);
      this.manager.tick();
    }));
  }

  private hasOpenPr(id: string) {
    const row = this.core.store.db.raw.prepare('SELECT pr FROM thread_pr WHERE thread_id=?').get(id);
    return !!row && JSON.parse(String(row.pr)).state === 'open';
  }

  private lost(thread: ThreadSummary, record: WaitRecord | null) {
    return record?.reason !== 'pr-open' && /^(exited|killed):/.test(thread.statusReason ?? '');
  }

  private sync(id: string) {
    const thread = this.core.store.getThread(id);
    const record = this.manager.waiting(id);
    if (!thread || unavailable(thread) || this.lost(thread, record)) {
      this.clearEscalation(record);
      this.manager.noteThreadGone(id);
      return;
    }
    if (this.durable(thread)) return;
    if (thread.status === 'waiting') {
      const reason = thread.statusReason ?? '等待外部结果';
      const external = (reason === 'approval' || reason === 'question') && this.core.store.listOpenInboxItems(id).length > 0;
      if (external && record?.escalationId) {
        this.clearEscalation(record);
        this.manager.release(id);
      }
      this.manager.beginWaiting(id, { reason, source: external ? { kind: 'external', description: 'user-response' } : null });
      return;
    }
    this.clearEscalation(record);
    if (thread.status === 'running') {
      this.core.modules.inbox.resolveThread(id, 'resumed');
      this.manager.noteTurnStart(id);
      return;
    }
    // 评审、验证和合并仍可操作。PR 关闭前，不能把它当成已经完成的依赖。
    if (reviewable(thread) || record?.reason === 'pr-open') {
      const blockers: Blocker[] = [];
      if (this.hasOpenPr(id)) blockers.push({ kind: 'pullRequest', id });
      if (this.core.hasBackground(id)) blockers.push({ kind: 'subAgent', id });
      // 崩溃可能发生在 PR 写入与重新对账之间。重启后完成判断的内存状态为空，仍需显式收走旧等待。
      if (!blockers.length && record) this.manager.release(id);
      this.manager.noteBlockers(id, blockers);
      this.manager.noteTurnEnd(id);
    } else if (record) {
      this.manager.noteTurnStart(id);
    }
  }

  private clearEscalation(record: WaitRecord | null) {
    if (record?.escalationId) this.core.modules.inbox.resolve(record.escalationId, 'woken');
  }

  private remind(wake: Wake) {
    const thread = this.core.store.getThread(wake.threadId);
    if (!thread || thread.isArchived || !manualWait(thread) || !this.batch) return;
    const summary = wake.cause === 'timer' ? '已到提醒时间，请查看线程。'
      : wake.cause === 'thread-completed' ? '等待的线程已完成，请查看结果。'
        : '等待的线程已停止或结果未确认，请核对进展。';
    const at = this.batch.at;
    if (wake.cause === 'external') return;
    restoreAfterWait(this.core.store.db, this.batch, thread.id, wake.cause);
    this.core.modules.inbox.raise({ threadId: thread.id, reason: wake.cause, summary, since: at, waitedMs: 0 }, at);
  }

  /** 消费等待、写入状态与待办在同一事务内完成。只在提交之后通知客户端。 */
  private write(fn: () => void) {
    return this.core.store.transaction(tx => {
      const sink = this.batch = new Sink(tx, this.core.now());
      try { fn(); return sink.committed; }
      finally { this.batch = undefined; }
    });
  }
}
