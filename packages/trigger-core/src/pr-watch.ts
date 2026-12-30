/**
 * PR 监视（FR-GIT-05）：定时轮询，在检查失败、必需检查通过、有新评审、冲突、进入合并队列时唤醒智能体。
 * 止损阈值可配；仅评论类事件默认不唤醒；同类事件聚合；子智能体不监视 PR，由父线程监视。
 *
 * 托管平台的查询由调用方注入，这里只做纯逻辑：比较前后两次快照得出事件、唤醒策略、同类聚合、止损。
 * 快照可能不完整（分页被截断、读取失败），冲突状态也可能未知，所以下结论时偏保守：
 * 同一个分支头上同一项检查只报一次失败；冲突状态未知不下结论；上一份快照的评论没读全时，只有排在最前面的新评论才算新评论。
 * 这里没有任何定时器：调用方按自己的节奏轮询，每次带最新快照来调 poll（或者用 pr-watch-loop.ts 的 PrWatchLoop）。
 */

export type CheckStatus = 'queued' | 'running' | 'success' | 'failure' | 'neutral' | 'skipped';

/** 这一份快照里哪些部分没读全。 */
export type WatchIncomplete = 'checks' | 'comments';

export interface PrSnapshot {
  repo: string;
  number: number;
  headSha: string;
  checks: readonly { name: string; status: CheckStatus; required?: boolean }[];
  reviews: readonly { id: string; state: 'approved' | 'changesRequested' | 'commented'; submittedAt: number }[];
  /** true 没有冲突；false 与基准分支有冲突；null 平台还没算出来，或者读不到。 */
  mergeable: boolean | null;
  inMergeQueue: boolean;
  /** 评论的标识，新的在前。 */
  commentIds: readonly string[];
  incomplete?: readonly WatchIncomplete[];
}

export type PrEventKind =
  | 'checks.failed'
  | 'checks.requiredPassed'
  | 'review.new'
  | 'conflict'
  | 'mergeQueue.entered'
  | 'comment.new';

export interface PrEvent {
  kind: PrEventKind;
  repo: string;
  number: number;
  headSha: string;
  at: number;
  details: string[];
}

/** 比较前后两次快照，得出这期间发生的事件。第一次调用（previous 为 null）只建立基线，不产生事件。 */
export function diffSnapshots(previous: PrSnapshot | null, current: PrSnapshot, at: number): PrEvent[] {
  const base = { repo: current.repo, number: current.number, headSha: current.headSha, at };
  if (previous === null) return [];
  const events: PrEvent[] = [];

  const wasFailing = new Set(previous.checks.filter((check) => check.status === 'failure').map((check) => check.name));
  const failingNow = current.checks.filter((check) => check.status === 'failure' && !wasFailing.has(check.name));
  if (failingNow.length > 0) {
    events.push({ ...base, kind: 'checks.failed', details: failingNow.map((check) => check.name) });
  }

  const requiredPassed = (snapshot: PrSnapshot): boolean => {
    const required = snapshot.checks.filter((check) => check.required === true);
    return required.length > 0 && required.every((check) => check.status === 'success');
  };
  if (requiredPassed(current) && !requiredPassed(previous)) {
    events.push({
      ...base,
      kind: 'checks.requiredPassed',
      details: current.checks.filter((check) => check.required === true).map((check) => check.name),
    });
  }

  const knownReviews = new Set(previous.reviews.map((review) => review.id));
  const newReviews = current.reviews.filter((review) => !knownReviews.has(review.id));
  if (newReviews.length > 0) {
    events.push({ ...base, kind: 'review.new', details: newReviews.map((review) => `${review.id}:${review.state}`) });
  }

  // 冲突状态未知（null）时不下结论：只有从「没冲突」变成「有冲突」才算新发生。
  if (current.mergeable === false && previous.mergeable === true) {
    events.push({ ...base, kind: 'conflict', details: [] });
  }
  if (current.inMergeQueue && !previous.inMergeQueue) events.push({ ...base, kind: 'mergeQueue.entered', details: [] });

  const knownComments = new Set(previous.commentIds);
  const newComments = current.commentIds.filter((id) => !knownComments.has(id));
  if (newComments.length > 0) events.push({ ...base, kind: 'comment.new', details: newComments });
  return events;
}

export interface WatchPolicy {
  /** 一个窗口内最多唤醒几次，默认 6。到了就聚合成一条摘要并停止唤醒，直到有人复位。 */
  maxWakesPerWindow?: number;
  /** 止损的窗口长度，默认 1 小时。 */
  windowMs?: number;
  /** 同类事件在这个时间内聚合成一次唤醒，默认 60 秒。 */
  aggregateMs?: number;
  /** 仅评论类事件要不要唤醒，默认不要。 */
  wakeOnComments?: boolean;
}

export interface WakeUp {
  threadId: string;
  events: PrEvent[];
  /** 这是不是止损触发时那一条一次性的摘要。 */
  summary: boolean;
  /** 到此刻为止被压下的事件数。 */
  suppressed: number;
}

export interface WatchState {
  snapshot: PrSnapshot | null;
  /** 窗口内每次唤醒的时刻。 */
  wakes: number[];
  tripped: boolean;
  summarySent: boolean;
  suppressed: number;
  pending: Map<PrEventKind, PrEvent[]>;
  pendingSince: Map<PrEventKind, number>;
  /** 当前分支头上已经报过失败的检查，同一条只报一次。 */
  failedSeen: Set<string>;
  /** 见过的评论。快照不完整时靠它认出哪些是早就有的。 */
  seenComments: Set<string>;
}

export type WatchErrorCode = 'not-watched' | 'already-watched' | 'subagent' | 'needs-human' | 'no-snapshot';

export class PrWatchError extends Error {
  readonly code: WatchErrorCode;

  constructor(code: WatchErrorCode, message: string) {
    super(message);
    this.name = 'PrWatchError';
    this.code = code;
  }
}

export type WatchActor = { kind: 'human'; deviceId: string } | { kind: 'automation'; name: string };

const DEFAULTS = { maxWakesPerWindow: 6, windowMs: 3_600_000, aggregateMs: 60_000, wakeOnComments: false };

export class PrWatcher {
  private readonly states = new Map<string, WatchState>();
  private readonly now: () => number;
  private readonly policy: Required<WatchPolicy>;

  constructor(options: { now?: () => number; policy?: WatchPolicy } = {}) {
    this.now = options.now ?? Date.now;
    this.policy = { ...DEFAULTS, ...options.policy };
  }

  /** 登记监视。子智能体不监视 PR，由父线程监视：调用方标明自己是子智能体的，直接拒绝。 */
  watch(input: { threadId: string; isSubagent: boolean; snapshot: PrSnapshot }): void {
    if (typeof input.threadId !== 'string' || input.threadId.trim().length === 0) throw new TypeError('线程标识不能为空');
    if (input.isSubagent) {
      throw new PrWatchError('subagent', '子智能体不监视 PR，由父线程监视');
    }
    if (this.states.has(input.threadId)) throw new PrWatchError('already-watched', `线程 ${input.threadId} 已经在监视了`);
    this.states.set(input.threadId, {
      snapshot: input.snapshot,
      wakes: [],
      tripped: false,
      summarySent: false,
      suppressed: 0,
      pending: new Map(),
      pendingSince: new Map(),
      failedSeen: new Set(),
      seenComments: new Set(input.snapshot.commentIds),
    });
  }

  unwatch(threadId: string): boolean {
    return this.states.delete(threadId);
  }

  isWatched(threadId: string): boolean {
    return this.states.has(threadId);
  }

  /** 已经止损、正在等人复位。复位之前轮询没有意义。 */
  isTripped(threadId: string): boolean {
    return this.states.get(threadId)?.tripped === true;
  }

  state(threadId: string): Readonly<WatchState> | undefined {
    return this.states.get(threadId);
  }

  /** 轮询一次：带入最新快照，返回这次该唤醒的内容。 */
  poll(threadId: string, snapshot: PrSnapshot): WakeUp[] {
    const state = this.states.get(threadId);
    if (state === undefined) throw new PrWatchError('not-watched', `线程 ${threadId} 没有在监视`);
    const now = this.now();
    const previous = state.snapshot;
    if (previous === null) throw new PrWatchError('not-watched', `线程 ${threadId} 没有在监视`);
    // 推了新的提交之后检查会重新跑，上一份的检查状态不再可比：按「上一份没有检查」来比。
    const moved = snapshot.headSha !== previous.headSha;
    if (moved) state.failedSeen.clear();
    const baseline: PrSnapshot = moved ? { ...previous, checks: [] } : previous;
    // 仅评论类事件默认不唤醒：这类事件直接不进聚合。
    const events = this.settle(state, baseline, snapshot, diffSnapshots(baseline, snapshot, now)).filter(
      (event) => this.policy.wakeOnComments === true || event.kind !== 'comment.new',
    );
    state.snapshot = snapshot;
    for (const event of events) {
      const group = state.pending.get(event.kind) ?? [];
      group.push(event);
      state.pending.set(event.kind, group);
      if (!state.pendingSince.has(event.kind)) state.pendingSince.set(event.kind, event.at);
    }

    const out: WakeUp[] = [];
    for (const [kind, group] of state.pending) {
      // 同类事件先攒一会儿再唤醒，这期间再来同类的并进同一条。
      if (now - (state.pendingSince.get(kind) ?? now) < this.policy.aggregateMs) continue;
      state.pending.delete(kind);
      state.pendingSince.delete(kind);
      if (state.tripped) {
        state.suppressed += group.length;
        continue;
      }
      state.wakes = state.wakes.filter((at) => now - at < this.policy.windowMs);
      if (state.wakes.length >= this.policy.maxWakesPerWindow) {
        // 止损：聚合成一条摘要，然后停止唤醒，直到有人复位。
        state.tripped = true;
        state.suppressed += group.length;
        if (!state.summarySent) {
          state.summarySent = true;
          out.push({ threadId, events: group, summary: true, suppressed: state.suppressed });
        }
        continue;
      }
      state.wakes.push(now);
      out.push({ threadId, events: group, summary: false, suppressed: state.suppressed });
    }
    return out;
  }

  /**
   * 按保守的规则修整比较出来的事件，记下哪些已经见过了：
   * - 检查失败：同一个分支头上同一项检查只报一次。分支头变了（推了新的提交）才重新算。
   * - 评论：见过的不再报。上一份快照的评论没读全时，只有排在最前面的、第一张见过的评论之前的那些才算新的。
   */
  private settle(state: WatchState, previous: PrSnapshot | null, current: PrSnapshot, events: PrEvent[]): PrEvent[] {
    if (previous === null) return [];
    // 上一份的评论没读全：排在第一张见过的评论之前的才是新来的，再往后的可能是当时没读到的旧评论。
    const restrict = previous.incomplete?.includes('comments') === true;
    const frontier = new Set<string>();
    if (restrict) {
      const known = new Set(previous.commentIds);
      for (const id of current.commentIds) {
        if (known.has(id)) break;
        frontier.add(id);
      }
    }
    const out: PrEvent[] = [];
    for (const event of events) {
      if (event.kind === 'checks.failed') {
        const fresh = event.details.filter((name) => !state.failedSeen.has(name));
        for (const name of fresh) state.failedSeen.add(name);
        if (fresh.length === 0) continue;
        out.push({ ...event, details: fresh });
        continue;
      }
      if (event.kind === 'comment.new') {
        const fresh = event.details.filter((id) => !state.seenComments.has(id) && (!restrict || frontier.has(id)));
        if (fresh.length === 0) continue;
        out.push({ ...event, details: fresh });
        continue;
      }
      out.push(event);
    }
    // 这一份里出现过的评论都记下：以后不会再当成新评论。
    for (const id of current.commentIds) state.seenComments.add(id);
    return out;
  }

  /** 止损之后由人复位。 */
  reset(threadId: string, actor: WatchActor | undefined): void {
    const state = this.states.get(threadId);
    if (state === undefined) throw new PrWatchError('not-watched', `线程 ${threadId} 没有在监视`);
    if (actor?.kind !== 'human') throw new PrWatchError('needs-human', '复位止损必须由人来发起');
    state.tripped = false;
    state.wakes = [];
    state.suppressed = 0;
  }
}
