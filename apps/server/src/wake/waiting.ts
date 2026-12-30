import type { Db } from '../db.ts';
import { CompletionGate, describeBlockers, type Blocker, type BlockerKind } from './completion.ts';

/**
 * 等待与唤醒源（FR-INB-10）：等待中的线程必须绑定唤醒源——外部事件、定时、另一个线程完成。
 * 没有唤醒源的等待，超时后升级为待办（交给编排器去生成），而且只升级一次。
 *
 * 这个模块不认识待办和线程的实现：升级和唤醒都只通过注入的两个回调交出去。
 */

export type WakeSource =
  | { kind: 'external'; description: string }
  | { kind: 'timer'; dueAt: number }
  | { kind: 'thread'; threadId: string };

export type WakeCause =
  /** 绑定的外部事件到了。 */
  | 'external'
  /** 定的时间到了。 */
  | 'timer'
  /** 等的那个线程完成了。 */
  | 'thread-completed'
  /** 等的那个线程归档或失败了：别再等下去。 */
  | 'thread-gone';

export interface WaitRecord {
  threadId: string;
  /** 在等什么，例如 `approval`、`question`、`pr-open`、`sub-agents`。 */
  reason: string;
  source: WakeSource | null;
  since: number;
  /** 没有唤醒源时的升级期限；有唤醒源时为 null。 */
  escalateAt: number | null;
  escalatedAt: number | null;
  /** 升级后产生的待办的标识。 */
  escalationId: string | null;
}

/** 一段没有唤醒源的等待超时了。 */
export interface Escalation {
  threadId: string;
  reason: string;
  since: number;
  waitedMs: number;
}

export interface Wake {
  threadId: string;
  reason: string;
  source: WakeSource;
  cause: WakeCause;
  /** 这段等待曾经升级成待办：编排器据此把那条待办收尾。 */
  escalationId: string | null;
}

export interface TurnEndReport {
  completed: boolean;
  blockers: Blocker[];
  /** 因为这次完成而被唤醒的线程。 */
  woken: Wake[];
}

export interface WakeDeps {
  db: Db;
  now?: () => number;
  /** 没有唤醒源的等待，过多久升级为待办。默认 10 分钟。 */
  unboundTimeoutMs?: number;
  /** 升级成待办：生成一条待办并返回它的标识。这次不收就返回 null，过一阵会再提醒。 */
  escalate: (escalation: Escalation) => string | null;
  /** 一段等待被唤醒了。编排器据此把线程转回进行中。 */
  onWake: (wake: Wake) => void;
  /** 计时器。测试里换成手动的。 */
  setTimer?: (callback: () => void, delayMs: number) => () => void;
  /** 计时器触发的处理里出了错。不给就把错误抛出去，不让它悄悄消失。 */
  onError?: (error: unknown) => void;
}

// 只追加，不改已经发布过的条目。
const SCHEMA: readonly string[] = [
  `CREATE TABLE wake_waits (
    thread_id TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    source TEXT,
    since INTEGER NOT NULL,
    escalate_at INTEGER,
    escalated_at INTEGER,
    escalation_id TEXT
  )`,
];

interface WaitRow {
  thread_id: string;
  reason: string;
  source: string | null;
  since: number;
  escalate_at: number | null;
  escalated_at: number | null;
  escalation_id: string | null;
}

function toRecord(row: WaitRow): WaitRecord {
  return {
    threadId: row.thread_id,
    reason: row.reason,
    source: row.source === null ? null : (JSON.parse(row.source) as WakeSource),
    since: row.since,
    escalateAt: row.escalate_at,
    escalatedAt: row.escalated_at,
    escalationId: row.escalation_id,
  };
}

const defaultSetTimer = (callback: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
};

/** 线程在等 PR 还是子智能体：两者都有时记成 PR，因为那是用户要去处理的事。 */
function reasonFor(blockers: readonly Blocker[]): string {
  return blockers.every((blocker) => blocker.kind === 'subAgent') ? 'sub-agents' : 'pr-open';
}

/** 等待的登记表与完成门。线程标识对它是不透明的字符串。 */
export class WakeManager {
  private readonly db: Db;
  private readonly gate = new CompletionGate();
  private readonly now: () => number;
  private readonly unboundTimeoutMs: number;
  private readonly escalate: WakeDeps['escalate'];
  private readonly onWake: WakeDeps['onWake'];
  private readonly setTimer: NonNullable<WakeDeps['setTimer']>;
  private readonly onError: WakeDeps['onError'];
  private cancelTimer: (() => void) | null = null;

  constructor(deps: WakeDeps) {
    this.db = deps.db;
    this.now = deps.now ?? Date.now;
    this.unboundTimeoutMs = deps.unboundTimeoutMs ?? 10 * 60 * 1000;
    this.escalate = deps.escalate;
    this.onWake = deps.onWake;
    this.setTimer = deps.setTimer ?? defaultSetTimer;
    this.onError = deps.onError;
    this.db.ensureSchema('wake', SCHEMA);
  }

  waiting(threadId: string): WaitRecord | null {
    const row = this.db.raw.prepare('SELECT * FROM wake_waits WHERE thread_id = ?').get(threadId) as WaitRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  close(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  isWaiting(threadId: string): boolean {
    return this.waiting(threadId) !== null;
  }

  /** 所有等着的线程，按开始等待的时间排序。 */
  listWaiting(): WaitRecord[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM wake_waits ORDER BY since, thread_id')
      .all() as unknown as WaitRow[];
    return rows.map(toRecord);
  }

  /** 还没有唤醒源的等待。回答“为什么卡住”时用得上（DP-12）。 */
  unbound(): WaitRecord[] {
    return this.listWaiting().filter((record) => record.source === null);
  }

  /** 线程开始等待。已经在等的线程保留原来的开始时间，所以重复登记不会把升级期限往后推。 */
  beginWaiting(threadId: string, wait: { reason: string; source?: WakeSource | null }): WaitRecord {
    const now = this.now();
    const existing = this.waiting(threadId);
    const source = wait.source ?? null;
    const record: WaitRecord =
      existing === null
        ? {
            threadId,
            reason: wait.reason,
            source,
            since: now,
            escalateAt: source === null ? now + this.unboundTimeoutMs : null,
            escalatedAt: null,
            escalationId: null,
          }
        : { ...existing, reason: wait.reason, source, escalateAt: source === null ? existing.escalateAt ?? now + this.unboundTimeoutMs : null };
    this.write(record);
    this.reschedule();
    return record;
  }

  /** 给一段已经在等的等待补上唤醒源。补上之后不再有升级期限；已经升级过的，升级仍然留着，唤醒时一并带走。 */
  bindSource(threadId: string, source: WakeSource): WaitRecord | null {
    const record = this.waiting(threadId);
    if (record === null) return null;
    const bound: WaitRecord = { ...record, source, escalateAt: null };
    this.write(bound);
    this.reschedule();
    return bound;
  }

  /** 外部事件到了，或者调用方明确要叫醒它。没在等的线程返回 null。 */
  wake(threadId: string, cause: WakeCause = 'external'): Wake | null {
    const wake = this.take(threadId, cause);
    if (wake !== null) this.emit([wake]);
    this.reschedule();
    return wake;
  }

  /**
   * 回合结束了。没有未关闭的 PR、没有运行中的子智能体才算完成，等着它的线程这时才被唤醒；
   * 还有阻塞就不算完成，线程转为等待这些事结束（FR-INB-10）。
   */
  noteTurnEnd(threadId: string): TurnEndReport {
    const verdict = this.gate.onTurnEnd(threadId);
    if (verdict.completed) {
      const woken = this.complete(threadId, 'thread-completed');
      return { completed: true, blockers: [], woken };
    }
    this.beginWaiting(threadId, {
      reason: reasonFor(verdict.blockers),
      source: { kind: 'external', description: describeBlockers(verdict.blockers) },
    });
    return { completed: false, blockers: verdict.blockers, woken: [] };
  }

  /** 线程又开始干活了：它自己的等待结束，悬着的完成作废。 */
  noteTurnStart(threadId: string): void {
    this.gate.onTurnStart(threadId);
    this.release(threadId);
    this.reschedule();
  }

  /** 一个 PR 关闭了，或者一个子智能体结束了。这是最后一个阻塞时，线程此刻才真正完成。 */
  noteBlockerCleared(threadId: string, kind: BlockerKind, id: string): Wake[] {
    const completedNow = this.gate.onBlockerCleared(threadId, { kind, id });
    if (!completedNow) {
      this.refreshBlockedWait(threadId);
      return [];
    }
    this.release(threadId);
    const woken = this.complete(threadId, 'thread-completed');
    this.reschedule();
    return woken;
  }

  /** 用一份最新的阻塞清单替换旧的（例如从代码托管平台同步未关闭的 PR）。 */
  noteBlockers(threadId: string, blockers: readonly Blocker[]): Wake[] {
    const completedNow = this.gate.setBlockers(threadId, blockers);
    if (!completedNow) {
      this.refreshBlockedWait(threadId);
      return [];
    }
    this.release(threadId);
    const woken = this.complete(threadId, 'thread-completed');
    this.reschedule();
    return woken;
  }

  /** 线程归档或失败了：它自己的等待不算数，等着它的线程也别再等下去。 */
  noteThreadGone(threadId: string): Wake[] {
    this.gate.forget(threadId);
    this.release(threadId);
    const woken = this.complete(threadId, 'thread-gone');
    this.reschedule();
    return woken;
  }

  /** 收走一段等待，不唤醒任何人（例如线程被归档）。 */
  release(threadId: string): WaitRecord | null {
    const record = this.waiting(threadId);
    if (record !== null) this.db.raw.prepare('DELETE FROM wake_waits WHERE thread_id = ?').run(threadId);
    return record;
  }

  /**
   * 处理所有到点的事：定时唤醒源的时间到了就唤醒；没有唤醒源的等待超时了就升级为待办。
   * 计时器到点会自动调用；测试里用注入的时钟直接调。
   */
  tick(): { woken: Wake[]; escalated: WaitRecord[] } {
    const now = this.now();
    const woken: Wake[] = [];
    const escalated: WaitRecord[] = [];
    for (const record of this.listWaiting()) {
      const { source } = record;
      if (source?.kind === 'timer' && now >= source.dueAt) {
        const wake = this.take(record.threadId, 'timer');
        if (wake !== null) woken.push(wake);
        continue;
      }
      if (source === null && record.escalateAt !== null && record.escalatedAt === null && now >= record.escalateAt) {
        const id = this.escalate({
          threadId: record.threadId,
          reason: record.reason,
          since: record.since,
          waitedMs: now - record.since,
        });
        // 回调里可能改过这条等待（例如补上了唤醒源），所以写回去之前重新读一次。
        const fresh = this.waiting(record.threadId);
        if (fresh === null) continue;
        if (id === null) {
          // 编排器这次没收：过一阵再提醒，不在每次处理时反复喊。
          this.write({ ...fresh, escalateAt: now + this.unboundTimeoutMs });
          continue;
        }
        const updated: WaitRecord = { ...fresh, escalatedAt: now, escalationId: id };
        this.write(updated);
        escalated.push(updated);
      }
    }
    this.emit(woken);
    this.reschedule();
    return { woken, escalated };
  }

  /** 启动时的恢复：重启前在等的线程，它们的提供方会话已经不在了，等待记录全部清掉，由编排器把线程标成已恢复。 */
  recover(): string[] {
    const threadIds = this.listWaiting().map((record) => record.threadId);
    for (const threadId of threadIds) {
      this.gate.forget(threadId);
      this.release(threadId);
    }
    this.reschedule();
    return threadIds;
  }

  /** 阻塞变了但还没清空：把这段等待的原因和说明更新成现状，回答“为什么卡住”时才是准的。 */
  private refreshBlockedWait(threadId: string): void {
    const blockers = this.gate.blockersOf(threadId);
    const record = this.waiting(threadId);
    if (blockers.length === 0 || !record || !['pr-open', 'sub-agents'].includes(record.reason)) return;
    this.write({
      ...record,
      reason: reasonFor(blockers),
      source: { kind: 'external', description: describeBlockers(blockers) },
    });
  }

  /** 这个线程真正完成了：叫醒所有等着它的线程。 */
  private complete(threadId: string, cause: WakeCause): Wake[] {
    const woken: Wake[] = [];
    for (const record of this.listWaiting()) {
      if (record.source?.kind === 'thread' && record.source.threadId === threadId) {
        const wake = this.take(record.threadId, cause);
        if (wake !== null) woken.push(wake);
      }
    }
    this.emit(woken);
    return woken;
  }

  /** 取走一段等待并组出唤醒通知，不调用回调。 */
  private take(threadId: string, cause: WakeCause): Wake | null {
    const record = this.waiting(threadId);
    if (record === null) return null;
    this.db.raw.prepare('DELETE FROM wake_waits WHERE thread_id = ?').run(threadId);
    return {
      threadId,
      reason: record.reason,
      source: record.source ?? { kind: 'external', description: cause },
      cause,
      escalationId: record.escalationId,
    };
  }

  private emit(wakes: Wake[]): void {
    for (const wake of wakes) this.onWake(wake);
  }

  private write(record: WaitRecord): void {
    this.db.raw
      .prepare(
        'INSERT INTO wake_waits (thread_id, reason, source, since, escalate_at, escalated_at, escalation_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET reason = excluded.reason, source = excluded.source, since = excluded.since, escalate_at = excluded.escalate_at, escalated_at = excluded.escalated_at, escalation_id = excluded.escalation_id',
      )
      .run(
        record.threadId,
        record.reason,
        record.source === null ? null : JSON.stringify(record.source),
        record.since,
        record.escalateAt,
        record.escalatedAt,
        record.escalationId,
      );
  }

  /** 为最近的一个到点的事排一个计时器：定时唤醒，或者没有唤醒源的等待的升级期限。 */
  private reschedule(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    const now = this.now();
    let next: number | null = null;
    for (const record of this.listWaiting()) {
      // 已经升级过的等待不再排计时器，否则每次处理完都会立刻再排一个，空转。
      const due =
        record.source?.kind === 'timer'
          ? record.source.dueAt
          : record.source === null && record.escalatedAt === null
            ? record.escalateAt
            : null;
      if (due !== null && (next === null || due < next)) next = due;
    }
    if (next === null) return;
    const delay = Math.max(0, Math.min(next - now, 2 ** 31 - 1));
    this.cancelTimer = this.setTimer(() => {
      this.cancelTimer = null;
      try {
        this.tick();
      } catch (error) {
        if (this.onError === undefined) throw error;
        this.onError(error);
      }
    }, delay);
  }
}
