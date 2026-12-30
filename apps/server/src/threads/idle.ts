/**
 * 闲置回收（FR-THR-08）：会话闲置一段时间后回收提供方进程，时长可配。
 * 有后台任务、有待审批、有等着送出的消息、检查点还没存完时，一律不回收。
 * 判断是纯函数，时间由调用方给；IdleReclaimer 负责记账和“到点再看一眼”，不轮询。
 */
import type { Db } from '../db.ts';
import { writeIn } from '../workspace/db-util.ts';

/** 默认闲置 30 分钟回收。 */
export const DEFAULT_IDLE_MS = 30 * 60_000;
/** 再短就会把刚用完的会话立刻收掉，所以设个下限。 */
export const MIN_IDLE_MS = 60_000;

/** idleMs 为 null 表示不回收。 */
export interface IdlePolicy {
  idleMs: number | null;
}

export interface ThreadActivity {
  threadId: string;
  /** 这个服务进程里有活着的提供方会话。 */
  sessionAlive: boolean;
  /** 回合正在进行中。 */
  busy: boolean;
  /** 等人处理的审批与提问数。 */
  openRequests: number;
  /**
   * 还在跑的后台任务数（后台命令、子智能体）。
   * TODO(contracts): 提供方事件里还没有后台任务的起止信号，先由调用方如实给出。
   */
  backgroundTasks: number;
  /** 等着送出的消息数。 */
  pendingMessages: number;
  /** 没做完之前不能动这个线程的事，例如检查点。 */
  holds: number;
  /** 最近一次活动（用户发消息、提供方有输出、状态变化）的时刻；不知道时为 null。 */
  lastActivityAt: number | null;
}

export interface ReclaimDecision {
  threadId: string;
  reason: 'idle-timeout';
  idleMs: number;
  /** 这是这个线程第几次被回收（不含这一次）。 */
  reclaimedBefore: number;
}

/** 现在为什么不能回收这个线程（与闲置了多久无关）。返回空数组表示只要闲置够了就能回收。 */
export function reclaimBlockers(activity: ThreadActivity): string[] {
  const blockers: string[] = [];
  if (!activity.sessionAlive) blockers.push('没有运行中的会话');
  if (activity.busy) blockers.push('回合进行中');
  if (activity.openRequests > 0) blockers.push(`有 ${activity.openRequests} 条待审批或待回答`);
  if (activity.backgroundTasks > 0) blockers.push(`有 ${activity.backgroundTasks} 个后台任务在跑`);
  if (activity.pendingMessages > 0) blockers.push(`有 ${activity.pendingMessages} 条消息等着送出`);
  if (activity.holds > 0) blockers.push('检查点还没存完');
  if (activity.lastActivityAt === null) blockers.push('不知道最近一次活动是什么时候');
  return blockers;
}

/** 这个线程现在能不能回收（FR-THR-08）。纯函数。 */
export function isReclaimable(activity: ThreadActivity, now: number, idleMs: number | null): boolean {
  if (idleMs === null || reclaimBlockers(activity).length > 0) return false;
  return now - (activity.lastActivityAt ?? now) >= idleMs;
}

/** 校验配置的闲置时长。 */
export function normalizeIdleMs(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_IDLE_MS || value > 365 * 86_400_000) {
    throw new RangeError(`闲置时长必须是 null（不回收）或 ${MIN_IDLE_MS} 到一年的毫秒数`);
  }
  return value;
}

interface MetaRow {
  thread_id: string;
  pinned: number;
  last_activity_at: number | null;
  reclaimed_count: number;
  last_reclaimed_at: number | null;
}

const SELECT_META = 'SELECT thread_id, pinned, last_activity_at, reclaimed_count, last_reclaimed_at FROM thread_meta';

export interface ReclaimerDeps {
  now?: () => number;
  /** 闲置多久回收。 */
  idleMs?: number | null;
  /** 定时器，测试里可以换成假的。 */
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class IdleReclaimer {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private idleMs: number | null;
  private timer: unknown = null;
  private snapshot: (() => readonly ThreadActivity[]) | null = null;
  private readonly listeners = new Set<(decisions: ReclaimDecision[]) => void>();

  constructor(db: Db, deps: ReclaimerDeps = {}) {
    this.db = db;
    this.now = deps.now ?? Date.now;
    this.idleMs = normalizeIdleMs(deps.idleMs === undefined ? DEFAULT_IDLE_MS : deps.idleMs);
    // 定时器不挡着进程退出。
    this.setTimer =
      deps.setTimer ??
      ((callback, delayMs) => {
        const handle = setTimeout(callback, delayMs);
        handle.unref();
        return handle;
      });
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  get policy(): IdlePolicy {
    return { idleMs: this.idleMs };
  }

  /** 改闲置时长。改成 null 表示不回收。 */
  setPolicy(idleMs: number | null): void {
    this.idleMs = normalizeIdleMs(idleMs);
    this.schedule();
  }

  /** 订阅回收决定。监听器在记账事务提交之后才被调用，所以里面可以再开事务（例如提交一条结束会话的副作用）。 */
  subscribe(listener: (decisions: ReclaimDecision[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 记下线程的最近一次活动。编排器每次提交这个线程的事件时调用；时刻只往前走。
   * 这一行可能已经被别的记账先建出来了（置顶、休眠的次数），那时 last_activity_at 还是空的：
   * SQLite 的 MAX 碰到 NULL 结果也是 NULL，所以要把空的当成 0，否则这一次活动记不上去。
   */
  touch(threadId: string, at: number): void {
    writeIn(this.db, () => {
      this.db.raw
        .prepare(
          `INSERT INTO thread_meta (thread_id, last_activity_at) VALUES (?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET last_activity_at = MAX(excluded.last_activity_at, IFNULL(thread_meta.last_activity_at, 0))`,
        )
        .run(threadId, at);
      this.schedule();
    });
  }

  lastActivity(threadId: string): number | null {
    const row = this.db.raw.prepare('SELECT last_activity_at FROM thread_meta WHERE thread_id = ?').get(threadId) as
      | { last_activity_at: number | null }
      | undefined;
    return row === undefined ? null : row.last_activity_at;
  }

  reclaimedCount(threadId: string): number {
    const row = this.db.raw.prepare('SELECT reclaimed_count FROM thread_meta WHERE thread_id = ?').get(threadId) as
      | { reclaimed_count: number }
      | undefined;
    return row?.reclaimed_count ?? 0;
  }

  /**
   * 检查一遍，把此刻该回收的线程记下来并返回。真正结束会话由调用方去做。
   * 自上次回收之后没有新活动的线程不会再次入选，免得结束不了时反复尝试。
   */
  tick(activities: readonly ThreadActivity[], now: number = this.now()): ReclaimDecision[] {
    const idleMs = this.idleMs;
    const decisions = writeIn(this.db, () => {
      const out: ReclaimDecision[] = [];
      if (idleMs === null) return out;
      for (const activity of activities) {
        if (!isReclaimable(activity, now, idleMs)) continue;
        const meta = this.meta(activity.threadId);
        if (meta !== null && meta.last_reclaimed_at !== null && meta.last_reclaimed_at >= (activity.lastActivityAt ?? 0)) continue;
        const reclaimedBefore = meta?.reclaimed_count ?? 0;
        this.db.raw
          .prepare(
            `INSERT INTO thread_meta (thread_id, reclaimed_count, last_reclaimed_at) VALUES (?, 1, ?)
             ON CONFLICT(thread_id) DO UPDATE SET
               reclaimed_count = thread_meta.reclaimed_count + 1,
               last_reclaimed_at = excluded.last_reclaimed_at`,
          )
          .run(activity.threadId, now);
        out.push({ threadId: activity.threadId, reason: 'idle-timeout', idleMs, reclaimedBefore });
      }
      return out;
    });
    if (decisions.length > 0) this.notify(decisions);
    return decisions;
  }

  /** 启动：到最早的截止时刻再看一眼，不轮询。 */
  start(snapshot: () => readonly ThreadActivity[]): void {
    this.snapshot = snapshot;
    this.schedule();
  }

  stop(): void {
    this.snapshot = null;
    this.schedule();
  }

  private notify(decisions: ReclaimDecision[]): void {
    for (const listener of this.listeners) listener(decisions);
  }

  private meta(threadId: string): MetaRow | null {
    const row = this.db.raw.prepare(`${SELECT_META} WHERE thread_id = ?`).get(threadId) as MetaRow | undefined;
    return row === undefined ? null : row;
  }

  /** 重新算下一次该什么时候检查。没有候选线程时不开定时器。 */
  private schedule(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    const snapshot = this.snapshot;
    if (snapshot === null || this.idleMs === null) return;
    const now = this.now();
    let next = Infinity;
    for (const activity of snapshot()) {
      if (reclaimBlockers(activity).length > 0) continue;
      const meta = this.meta(activity.threadId);
      if (meta !== null && meta.last_reclaimed_at !== null && meta.last_reclaimed_at >= (activity.lastActivityAt ?? 0)) continue;
      const deadline = (activity.lastActivityAt ?? now) + this.idleMs;
      if (deadline < next) next = deadline;
    }
    if (!Number.isFinite(next)) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (this.snapshot !== null) this.tick(this.snapshot());
      this.schedule();
    }, Math.max(0, next - now));
  }
}
