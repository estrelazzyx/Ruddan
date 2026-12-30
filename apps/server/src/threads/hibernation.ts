/**
 * 会话休眠（FR-THR-13）：长时间没人看、又空着的会话自动停掉，人回来看的时候再恢复。
 *
 * 与闲置回收（FR-THR-08，idle.ts）是两回事。那一条只看“空了多久”，到点就收，等人发下一条消息；
 * 这一条还要求“多久没人在看”，停掉之后人一回来就主动把会话接回来。所以它只在驱动声明了
 * 支持恢复会话时才启用，而且默认关闭——接不回来的会话停掉就等于丢了终端，那种情况归闲置回收管。
 *
 * 判断是纯函数，时间由调用方给；Hibernator 只记“谁在看哪个线程”和“到点再看一眼”，不轮询。
 * 谁在看只记在这个服务进程里，不落库：进程重启之后没有会话活着，也就谈不上谁在看。
 */
import type { Db } from '../db.ts';
import { writeIn } from '../workspace/db-util.ts';
import { reclaimBlockers, type ThreadActivity } from './idle.ts';

/** 默认 15 分钟没人看、也没动静就休眠。 */
export const DEFAULT_HIBERNATE_MS = 15 * 60_000;
/** 再短就会把人刚离开的会话立刻收掉，所以设个下限。 */
export const MIN_HIBERNATE_MS = 60_000;

export interface HibernatePolicy {
  /** 默认关闭（FR-THR-13）。 */
  enabled: boolean;
  /** 没人看且空闲多久之后休眠。 */
  afterMs: number;
}

export const DEFAULT_HIBERNATE_POLICY: Readonly<HibernatePolicy> = Object.freeze({
  enabled: false,
  afterMs: DEFAULT_HIBERNATE_MS,
});

export interface HibernateDecision {
  threadId: string;
  reason: 'invisible-idle';
  afterMs: number;
  /** 从什么时候起没人在看。 */
  invisibleSince: number;
  /** 这是这个线程第几次被休眠（不含这一次）。 */
  hibernatedBefore: number;
}

/** 人回来了，这个线程的会话该接回来。 */
export interface WakeDecision {
  threadId: string;
  reason: 'returned';
  hibernatedAt: number;
}

/** 校验配置的休眠时长。 */
export function normalizeHibernateMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_HIBERNATE_MS || value > 365 * 86_400_000) {
    throw new RangeError(`休眠时长必须是 ${MIN_HIBERNATE_MS} 到一年的毫秒数`);
  }
  return value;
}

export interface HibernateContext {
  /** 策略关着就不休眠。 */
  enabled: boolean;
  afterMs: number;
  /** 这个线程的驱动支持恢复会话。拿不准就是 false。 */
  supportsResume: boolean;
  /** 从什么时候起没人在看这个线程；正有人在看、或者不知道时为 null。 */
  invisibleSince: number | null;
}

/** 与时间无关的原因：现在无论如何不能休眠这个线程。 */
function standingBlockers(activity: ThreadActivity, context: Pick<HibernateContext, 'enabled' | 'supportsResume' | 'invisibleSince'>): string[] {
  const blockers = reclaimBlockers(activity);
  if (!context.enabled) blockers.push('会话休眠没有开启');
  if (!context.supportsResume) blockers.push('这个提供方不支持恢复会话，停掉就接不回来');
  if (context.invisibleSince === null) blockers.push('有人在看这个线程');
  return blockers;
}

/** 从哪一刻起算“没人看且空闲”：两件事都成立之后。 */
const quietSince = (activity: ThreadActivity, invisibleSince: number): number => Math.max(invisibleSince, activity.lastActivityAt ?? 0);

/** 现在为什么不能休眠这个线程。返回空数组表示此刻就该休眠。 */
export function hibernateBlockers(activity: ThreadActivity, context: HibernateContext, now: number): string[] {
  const blockers = standingBlockers(activity, context);
  if (blockers.length > 0 || context.invisibleSince === null) return blockers;
  if (now - quietSince(activity, context.invisibleSince) < context.afterMs) blockers.push('没人看且空闲的时间还不够久');
  return blockers;
}

/** 这个线程现在该不该休眠（FR-THR-13）。纯函数。 */
export function isHibernatable(activity: ThreadActivity, context: HibernateContext, now: number): boolean {
  return hibernateBlockers(activity, context, now).length === 0;
}

/** 这个线程最晚到什么时候该休眠；此刻因为与时间无关的原因不能休眠时为 null。 */
export function hibernateDeadline(activity: ThreadActivity, context: HibernateContext): number | null {
  if (standingBlockers(activity, context).length > 0 || context.invisibleSince === null) return null;
  return quietSince(activity, context.invisibleSince) + context.afterMs;
}

export interface HibernatorDeps {
  now?: () => number;
  /** 定时器，测试里可以换成假的。 */
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** 这个线程的驱动支持不支持恢复会话。不给就一律当作不支持：那样谁也不会被休眠。 */
  supportsResume?: (threadId: string) => boolean;
  /** 初始策略。不给就是默认的关闭。 */
  policy?: Partial<HibernatePolicy>;
}

interface MetaRow {
  hibernated_at: number | null;
  hibernated_count: number;
  last_activity_at: number | null;
}

const SELECT_META = 'SELECT hibernated_at, hibernated_count, last_activity_at FROM thread_meta WHERE thread_id = ?';

export class Hibernator {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly supportsResumeOf: (threadId: string) => boolean;
  private policy: HibernatePolicy;
  private timer: unknown = null;
  private snapshot: (() => readonly ThreadActivity[]) | null = null;
  /** 每个线程正被哪些查看者看着（连接、窗口）。 */
  private readonly watchers = new Map<string, Set<string>>();
  /** 从什么时候起没人在看。只记这个进程里的，不落库。 */
  private readonly unseenSince = new Map<string, number>();
  private readonly listeners = new Set<(decisions: HibernateDecision[]) => void>();

  constructor(db: Db, deps: HibernatorDeps = {}) {
    this.db = db;
    this.now = deps.now ?? Date.now;
    this.policy = normalizePolicy(deps.policy);
    this.setTimer =
      deps.setTimer ??
      ((callback, delayMs) => {
        const handle = setTimeout(callback, delayMs);
        handle.unref();
        return handle;
      });
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.supportsResumeOf = deps.supportsResume ?? (() => false);
  }

  get policyOf(): Readonly<HibernatePolicy> {
    return this.policy;
  }

  /** 改策略。关掉之后再打开，从打开那一刻重新计时。 */
  setPolicy(policy: Partial<HibernatePolicy>): void {
    this.policy = normalizePolicy({ ...this.policy, ...policy });
    this.schedule();
  }

  /** 订阅休眠决定。监听器在记账事务提交之后才被调用，所以里面可以再开事务（例如提交一条结束会话的副作用）。 */
  subscribe(listener: (decisions: HibernateDecision[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---------- 谁在看（FR-THR-13） ----------

  /** 有人开始看这个线程（订阅了它的事件）。viewer 是连接或窗口的标识。 */
  watch(threadId: string, viewer: string): void {
    const watchers = this.watchers.get(threadId) ?? new Set<string>();
    const wasWatched = watchers.size > 0;
    watchers.add(viewer);
    this.watchers.set(threadId, watchers);
    // 之前没人在看：从现在起算“有人在看”，这一段没人看的时间作废。
    if (!wasWatched) this.unseenSince.delete(threadId);
    this.schedule();
  }

  /** 有人不看了。返回这个线程是否还有别人在看。 */
  unwatch(threadId: string, viewer: string): boolean {
    const watchers = this.watchers.get(threadId);
    if (watchers === undefined) return false;
    watchers.delete(viewer);
    if (watchers.size > 0) return true;
    this.watchers.delete(threadId);
    this.unseenSince.set(threadId, this.now());
    this.schedule();
    return false;
  }

  /** 一个查看者断开了（连接关闭）：把它从所有线程上摘掉。返回因此变成没人在看的线程。 */
  unwatchAll(viewer: string): string[] {
    const left: string[] = [];
    for (const threadId of [...this.watchers.keys()]) {
      if (this.watchers.get(threadId)?.has(viewer) === true && !this.unwatch(threadId, viewer)) left.push(threadId);
    }
    return left;
  }

  isWatched(threadId: string): boolean {
    return (this.watchers.get(threadId)?.size ?? 0) > 0;
  }

  /**
   * 从什么时候起没人在看这个线程。正有人在看时为 null。
   * 这个进程里从没人看过它时，从第一次问起的那一刻算——不替它猜更早的时刻。
   */
  invisibleSince(threadId: string, now: number = this.now()): number | null {
    if (this.isWatched(threadId)) return null;
    let since = this.unseenSince.get(threadId);
    if (since === undefined) {
      since = now;
      this.unseenSince.set(threadId, since);
    }
    return since;
  }

  // ---------- 休眠与恢复 ----------

  /** 这个线程上一次是不是被休眠的（之后没有过新活动）。 */
  isHibernated(threadId: string): boolean {
    return this.dormantMark(threadId) !== null;
  }

  /**
   * 检查一遍，把此刻该休眠的线程记下来并返回。真正结束会话由调用方去做。
   * 休眠之后没有新活动的线程不会再次入选，免得结束不了时反复尝试。
   */
  tick(activities: readonly ThreadActivity[], now: number = this.now()): HibernateDecision[] {
    const policy = this.policy;
    const decisions = writeIn(this.db, () => {
      const out: HibernateDecision[] = [];
      for (const activity of activities) {
        if (!isHibernatable(activity, this.contextOf(activity, now), now)) continue;
        if (this.dormantMark(activity.threadId) !== null) continue;
        const before = this.meta(activity.threadId)?.hibernated_count ?? 0;
        this.db.raw
          .prepare(
            `INSERT INTO thread_meta (thread_id, hibernated_count, hibernated_at) VALUES (?, 1, ?)
             ON CONFLICT(thread_id) DO UPDATE SET
               hibernated_count = thread_meta.hibernated_count + 1,
               hibernated_at = excluded.hibernated_at`,
          )
          .run(activity.threadId, now);
        out.push({
          threadId: activity.threadId,
          reason: 'invisible-idle',
          afterMs: policy.afterMs,
          invisibleSince: this.invisibleSince(activity.threadId, now) ?? now,
          hibernatedBefore: before,
        });
      }
      return out;
    });
    if (decisions.length > 0) this.notify(decisions);
    return decisions;
  }

  /**
   * 人回来了（或者有别的事让调用方想知道该不该接回会话）。这个线程是被休眠的、而且现在没有活着的会话，
   * 就返回一条恢复决定，并把休眠的记号销掉；同一回休眠只恢复一次。
   */
  wake(threadId: string, context: { sessionAlive: boolean }): WakeDecision | null {
    return writeIn(this.db, () => {
      const meta = this.meta(threadId);
      if (meta === null || this.dormantMark(threadId) === null) return null;
      const hibernatedAt = meta.hibernated_at ?? 0;
      this.db.raw.prepare('UPDATE thread_meta SET hibernated_at = NULL WHERE thread_id = ?').run(threadId);
      // 已经有活着的会话（别处给它发过消息）：没什么可接的。
      if (context.sessionAlive) return null;
      return { threadId, reason: 'returned', hibernatedAt };
    });
  }

  /** 启动：先清掉上一回进程留下的休眠记号（那时没有会话活着，谈不上接回来），再到最早的截止时刻再看一眼。 */
  start(snapshot: () => readonly ThreadActivity[]): void {
    writeIn(this.db, () => {
      this.db.raw.prepare('UPDATE thread_meta SET hibernated_at = NULL WHERE hibernated_at IS NOT NULL').run();
    });
    this.snapshot = snapshot;
    this.watchers.clear();
    this.unseenSince.clear();
    this.schedule();
  }

  stop(): void {
    this.snapshot = null;
    this.watchers.clear();
    this.unseenSince.clear();
    this.schedule();
  }

  private contextOf(activity: ThreadActivity, now: number): HibernateContext {
    return {
      enabled: this.policy.enabled,
      afterMs: this.policy.afterMs,
      supportsResume: this.supportsResumeOf(activity.threadId),
      invisibleSince: this.invisibleSince(activity.threadId, now),
    };
  }

  private notify(decisions: HibernateDecision[]): void {
    for (const listener of this.listeners) listener(decisions);
  }

  private meta(threadId: string): MetaRow | null {
    const row = this.db.raw.prepare(SELECT_META).get(threadId) as MetaRow | undefined;
    return row === undefined ? null : row;
  }

  /** 这个线程此刻算不算“休眠中”：休眠过，并且之后没有新活动。 */
  private dormantMark(threadId: string): number | null {
    const meta = this.meta(threadId);
    if (meta === null || meta.hibernated_at === null) return null;
    return meta.hibernated_at >= (meta.last_activity_at ?? 0) ? meta.hibernated_at : null;
  }

  /** 重新算下一次该什么时候检查。没有候选线程、或者策略关着时不开定时器。 */
  private schedule(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    const snapshot = this.snapshot;
    if (snapshot === null || !this.policy.enabled) return;
    const now = this.now();
    let next = Infinity;
    for (const activity of snapshot()) {
      if (this.dormantMark(activity.threadId) !== null) continue;
      const deadline = hibernateDeadline(activity, this.contextOf(activity, now));
      if (deadline !== null && deadline < next) next = deadline;
    }
    if (!Number.isFinite(next)) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (this.snapshot !== null) this.tick(this.snapshot());
      this.schedule();
    }, Math.max(0, next - now));
  }
}

function normalizePolicy(policy: Partial<HibernatePolicy> | undefined): HibernatePolicy {
  return {
    enabled: policy?.enabled ?? DEFAULT_HIBERNATE_POLICY.enabled,
    afterMs: normalizeHibernateMs(policy?.afterMs ?? DEFAULT_HIBERNATE_POLICY.afterMs),
  };
}
