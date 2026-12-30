/**
 * 线程模块对外的入口（WP-7）：发消息之前的组装、追问队列、闲置回收、置顶、重试。
 * 线程本身的状态机与持久化在核心的编排器和 Store 里；这里补的是它们没有的部分。
 */
import type { Db } from '../db.ts';
import {
  DEFAULT_HIBERNATE_POLICY,
  Hibernator,
  normalizeHibernateMs,
  type HibernateDecision,
  type HibernatePolicy,
  type WakeDecision,
} from './hibernation.ts';
import { IdleReclaimer, type IdlePolicy, type ReclaimDecision, type ReclaimerDeps, type ThreadActivity } from './idle.ts';
import { MessageQueue, type Delivery, type EnqueueResult, type FollowUpCapabilities, type FollowUpKind, type QueuedMessage, type ThreadSituation } from './queue.ts';
import { THREADS_SCHEMA } from './schema.ts';
import { writeIn } from '../workspace/db-util.ts';
export {
  COMPOSE_LIMITS,
  composeMessage,
  isTextType,
  planModelChange,
  transcriptLines,
  type ComposeAttachment,
  type ComposeContext,
  type ComposeErrorCode,
  type ComposeInput,
  type ComposeMention,
  type ComposedAttachment,
  type ComposedMention,
  type ComposedMessage,
  type ComposeRefusal,
  type ModelChange,
} from './compose.ts';
export {
  hibernateBlockers,
  hibernateDeadline,
  isHibernatable,
  type HibernateContext,
  type HibernatorDeps,
} from './hibernation.ts';

export interface ThreadsDeps extends ReclaimerDeps {
  /** 会话休眠（FR-THR-13）：哪些线程的驱动支持恢复会话。不给就一律当作不支持，谁也不会被休眠。 */
  supportsResume?: (threadId: string) => boolean;
  /** 会话休眠的初始策略。不给就是默认的关闭。 */
  hibernate?: Partial<HibernatePolicy>;
}

export class Threads {
  private readonly db: Db;
  private readonly now: () => number;
  readonly queue: MessageQueue;
  readonly reclaimer: IdleReclaimer;
  readonly hibernator: Hibernator;

  constructor(db: Db, deps: ThreadsDeps = {}) {
    this.db = db;
    db.ensureSchema('threads', THREADS_SCHEMA);
    this.now = deps.now ?? Date.now;
    this.queue = new MessageQueue(db);
    this.reclaimer = new IdleReclaimer(db, deps);
    this.hibernator = new Hibernator(db, {
      now: deps.now,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
      supportsResume: deps.supportsResume,
      policy: deps.hibernate,
    });
  }

  // ---------- 追问（FR-THR-12、14） ----------

  /** 收下一条追问。messageKey 是幂等标识：同一个标识重复提交不会送两遍。 */
  followUp(input: { threadId: string; kind: FollowUpKind; text: string; messageKey: string }): EnqueueResult {
    return this.queue.enqueue({ ...input, at: this.now() });
  }

  /**
   * 取出现在该送出的追问。编排器在 thread.send 的裁决事务里、以及每次线程状态变化之后调用，
   * 对每一条按 as 决定怎么送：send 写进会话，feedback 当作对未决请求的答复（FR-PRM-05）。
   */
  deliver(threadId: string, situation: ThreadSituation, capabilities: FollowUpCapabilities): Delivery[] {
    return this.queue.drain(threadId, situation, capabilities, this.now());
  }

  // ---------- 闲置回收（FR-THR-08） ----------

  /** 编排器每提交一条这个线程的事件就调一次。 */
  touch(threadId: string, at?: number): void {
    this.reclaimer.touch(threadId, at ?? this.now());
  }

  lastActivity(threadId: string): number | null {
    return this.reclaimer.lastActivity(threadId);
  }

  get idlePolicy(): IdlePolicy {
    return this.reclaimer.policy;
  }

  setIdlePolicy(idleMs: number | null): void {
    this.reclaimer.setPolicy(idleMs);
  }

  /** 检查一遍，返回此刻该回收的线程。结束会话由调用方去做。 */
  reclaimIdle(activities: readonly ThreadActivity[], at?: number): ReclaimDecision[] {
    return this.reclaimer.tick(activities, at ?? this.now());
  }

  // ---------- 会话休眠（FR-THR-13） ----------

  get hibernatePolicy(): Readonly<HibernatePolicy> {
    return this.hibernator.policyOf;
  }

  /** 改休眠策略。默认关闭；时长不合法时抛 RangeError，原策略不变。 */
  setHibernatePolicy(policy: Partial<HibernatePolicy>): void {
    const afterMs = policy.afterMs === undefined ? this.hibernator.policyOf.afterMs : normalizeHibernateMs(policy.afterMs);
    this.hibernator.setPolicy({ ...policy, afterMs });
  }

  /** 有人开始看这个线程（订阅了它的事件）。viewer 是连接或窗口的标识。 */
  watch(threadId: string, viewer: string): void {
    this.hibernator.watch(threadId, viewer);
  }

  /** 有人不看了。返回这个线程是否还有别人在看。 */
  unwatch(threadId: string, viewer: string): boolean {
    return this.hibernator.unwatch(threadId, viewer);
  }

  /** 一个查看者断开了：把它从所有线程上摘掉。返回因此变成没人在看的线程。 */
  unwatchAll(viewer: string): string[] {
    return this.hibernator.unwatchAll(viewer);
  }

  isWatched(threadId: string): boolean {
    return this.hibernator.isWatched(threadId);
  }

  /** 检查一遍，返回此刻该休眠的线程。结束会话由调用方去做。 */
  hibernateIdle(activities: readonly ThreadActivity[], at?: number): HibernateDecision[] {
    return this.hibernator.tick(activities, at ?? this.now());
  }

  /** 这个线程此刻算不算休眠中（休眠过、之后没有新活动）。 */
  isHibernated(threadId: string): boolean {
    return this.hibernator.isHibernated(threadId);
  }

  /**
   * 人回来了。这个线程是被休眠的、而且现在没有活着的会话，就返回一条恢复决定；同一次休眠只返回一次。
   * 接回会话由调用方去做（带着 resumeSessionId 启动，不写输入）。
   */
  wake(threadId: string, context: { sessionAlive: boolean }): WakeDecision | null {
    return this.hibernator.wake(threadId, context);
  }

  // ---------- 置顶与重试（FR-THR-04） ----------

  setPinned(threadId: string, pinned: boolean): void {
    writeIn(this.db, () => {
      this.db.raw
        .prepare('INSERT INTO thread_meta (thread_id, pinned) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET pinned = excluded.pinned')
        .run(threadId, pinned ? 1 : 0);
    });
  }

  isPinned(threadId: string): boolean {
    const row = this.db.raw.prepare('SELECT pinned FROM thread_meta WHERE thread_id = ?').get(threadId) as { pinned: number } | undefined;
    return row?.pinned === 1;
  }

  /** 置顶的线程，供列表排序用。 */
  listPinned(): string[] {
    const rows = this.db.raw.prepare('SELECT thread_id FROM thread_meta WHERE pinned = 1 ORDER BY rowid').all() as unknown as {
      thread_id: string;
    }[];
    return rows.map((row) => row.thread_id);
  }

  /** 把这个线程最近送出的那条消息原样再排一次（FR-THR-04 的“重试”）。没有可重试的消息时如实返回。 */
  retry(threadId: string, messageKey: string): EnqueueResult | null {
    const last: QueuedMessage | null = this.queue.lastDelivered(threadId);
    if (last === null) return null;
    return this.followUp({ threadId, kind: last.kind, text: last.text, messageKey });
  }
}
