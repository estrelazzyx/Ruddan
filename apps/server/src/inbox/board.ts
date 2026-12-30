/**
 * 统一的待办收件箱（FR-INB-01 到 08、11）。
 * 首屏是把两样东西合起来的一份投影：
 * - 请求类待办：审批与提问。内核已经落库（inbox_items），这里只读出来、补齐展示用的字段。
 * - 状态类待办：待审查（线程就绪）、失败待处理。由线程状态推导，不另存一份，所以不会与线程状态不一致。
 * 每一项都有稳定的键：同一件事只出现一次；状态变了才是新的一件事。
 * 任何变化都算出一个只增不减的修订号并发出 inbox.changed，多端拿它对账（FR-INB-06）。
 */
import { randomUUID } from 'node:crypto';
import type { EvidenceStatus, ThreadSummary } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { Store } from '../store.ts';
import { writeIn } from '../workspace/db-util.ts';
import { headlineOf } from './card.ts';

// TODO(contracts): InboxKind 目前只有 approval | question，这里补上了 waiting（等待超时没人管）、review 与 failed。
export type InboxItemKind = 'approval' | 'question' | 'waiting' | 'review' | 'failed';
/** 在待办项里能直接做什么：答复、点进去看、重试、审查。 */
export type InboxAction = 'respond' | 'open' | 'retry' | 'review';

/**
 * 风险从高到低：智能体正卡着等批准的最急，其次是失败了要人处理的，再次是等回答的；
 * 等待超时是提醒人去看一眼，排在后面；待审查最不急。
 */
const RISK: readonly InboxItemKind[] = ['approval', 'failed', 'question', 'waiting', 'review'];

const NO_DETAILS = { command: null, paths: null, options: null, recommendedOptionId: null, agentName: null } as const;

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');

/** 等待时长写成一句给人看的话。 */
export function formatWaited(ms: number): string {
  if (ms < 60_000) return '不到 1 分钟';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

/** 审批卡上要显示的确切内容，由权限模块提供。 */
export interface ApprovalDetails {
  command: string[] | null;
  paths: string[] | null;
  /** 发起请求的子智能体的名字（FR-PRM-04）。 */
  agentName: string | null;
}

export interface InboxEntry {
  /** 稳定的键：请求类用待办本身的 ID，状态类是“类型:线程:状态事件的序号”。 */
  key: string;
  kind: InboxItemKind;
  threadId: string;
  threadTitle: string;
  projectRoot: string | null;
  environmentId: string;
  /** 一句话摘要：智能体想做什么、问了什么，或出了什么事。 */
  summary: string;
  verification?: EvidenceStatus | 'running';
  /** 已经等了多久（FR-INB-02）。 */
  waitedMs: number;
  createdAt: number;
  /** 在待办项里能直接做什么。 */
  action: InboxAction;
  command: string[] | null;
  paths: string[] | null;
  /** 提供方给出的选项，原样；没有就是 null。 */
  options: { id: string; label: string }[] | null;
  recommendedOptionId: string | null;
  agentName: string | null;
  /** 被暂时收起时，到这个时刻重新出现；否则为 null。 */
  snoozedUntil: number | null;
}

export interface InboxSummary {
  total: number;
  byKind: Record<InboxItemKind, number>;
  /** 等得最久的一项已经等了多久。 */
  oldestWaitedMs: number;
}

export interface InboxListing {
  revision: number;
  asOf: number;
  items: InboxEntry[];
  summary: InboxSummary;
}

/** 收件箱有变化时发出，所有设备拿它对账。 */
export interface InboxChange {
  /** 只增不减。客户端拿它判断自己有没有漏掉变更。 */
  revision: number;
  added: string[];
  removed: string[];
  changed: string[];
  at: number;
}

export interface InboxSource {
  /** 内核的状态库，只读。 */
  store: Store;
  environment: { id: string; name: string };
  /** 覆盖摘要中的项目归属。显式返回 null 表示临时线程。 */
  projectOf?(threadId: string): string | null;
  /** 审批卡上要显示的确切内容。 */
  approvalOf?(threadId: string, requestId: string): ApprovalDetails | null;
  /**
   * 一个空闲的线程算不算“待审查”。默认：做完一轮、并且属于某个项目的线程才算；
   * 临时线程只是问答，做完一轮不打扰人。
   */
  reviewable?(thread: ThreadSummary, context: { projectRoot: string | null }): boolean;
}

export type SnoozeResult = { ok: true; entry: InboxEntry } | { ok: false; code: 'not-found' | 'invalid-until'; message: string };
export type DismissResult = { ok: true } | { ok: false; code: 'not-found' | 'not-dismissible'; message: string };

export interface BoardDeps {
  now?: () => number;
}

interface RaisedRow {
  id: string;
  thread_id: string;
  summary: string;
  since: number;
  raised_at: number;
}

const STATE_EVENT_PREFIX = '{"type":"thread.state"%';

/** 失败原因翻译成一句给人看的话。 */
export function describeFailure(reason: string | null): string {
  if (reason === null) return '线程失败了，原因未知';
  if (reason === 'spawn-failed') return '会话启动失败';
  if (reason === 'turn:error') return '这一轮出错结束';
  if (reason.startsWith('killed:')) return `会话被信号 ${reason.slice('killed:'.length)} 结束`;
  return `线程失败（${reason}）`;
}

function describeReview(reason: string | null): Pick<InboxEntry, 'summary' | 'verification'> {
  switch (reason) {
    case 'verify:running': return { verification: 'running', summary: '正在验证工作区，结果将在这里更新' };
    case 'verify:missing': return { verification: 'missing', summary: '无验证证据，请检查项目配置或工作区' };
    case 'verify:skipped': return { verification: 'skipped', summary: '验证已跳过，无验证证据' };
    case 'verify:failed': return { verification: 'failed', summary: '验证失败，请查看验证摘要' };
    case 'verify:expired': return { verification: 'expired', summary: '验证证据已过期，请重新验证' };
    case 'verify:passed': return { verification: 'passed', summary: '验证通过，等待审查' };
    default: return { summary: '这一轮做完了，等你审查' };
  }
}

function fingerprint(entry: InboxEntry): string {
  return JSON.stringify([
    entry.kind,
    entry.threadTitle,
    entry.projectRoot,
    entry.summary,
    entry.verification,
    entry.action,
    entry.command,
    entry.paths,
    entry.options,
    entry.recommendedOptionId,
    entry.agentName,
    entry.snoozedUntil,
  ]);
}

/** 先按风险，同类里等得久的在前（FR-INB-07），最后按键，保证顺序稳定。 */
const byRisk = (a: InboxEntry, b: InboxEntry): number =>
  RISK.indexOf(a.kind) - RISK.indexOf(b.kind) || b.waitedMs - a.waitedMs || (a.key < b.key ? -1 : 1);

export class InboxBoard {
  private readonly db: Db;
  private readonly source: InboxSource;
  private readonly now: () => number;
  private readonly listeners = new Set<(change: InboxChange) => void>();
  private seen = new Map<string, string>();
  private seenSnoozed = new Map<string, string>();
  private primed = false;

  constructor(db: Db, source: InboxSource, deps: BoardDeps = {}) {
    this.db = db;
    this.source = source;
    this.now = deps.now ?? Date.now;
  }

  subscribe(listener: (change: InboxChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 目前的修订号。落在数据库里，服务重启后接着涨。 */
  revision(): number {
    const row = this.db.raw.prepare('SELECT revision FROM inbox_revision WHERE id = 1').get() as { revision: number } | undefined;
    return row?.revision ?? 0;
  }

  /** 首屏的待办队列。默认按风险与等待时长排序，可按类型、项目筛选（FR-INB-07）。 */
  list(options: { includeSnoozed?: boolean; kinds?: readonly InboxItemKind[]; projectRoot?: string; at?: number } = {}): InboxListing {
    const at = options.at ?? this.now();
    // 先对一次账：“稍后处理”到点重新出现这类只随时间发生的变化，没有事件会触发对账，靠取列表时补上。
    this.refresh(at);
    const ordered = this.compute(at).sort(byRisk);
    const all = ordered.filter((entry) => entry.snoozedUntil === null || entry.snoozedUntil <= at);
    const items = (options.includeSnoozed ? ordered : all).filter(
      (entry) =>
        (options.kinds === undefined || options.kinds.includes(entry.kind)) &&
        (options.projectRoot === undefined || entry.projectRoot === options.projectRoot),
    );
    const byKind: Record<InboxItemKind, number> = { approval: 0, failed: 0, question: 0, waiting: 0, review: 0 };
    let oldestWaitedMs = 0;
    for (const entry of all) {
      byKind[entry.kind] += 1;
      oldestWaitedMs = Math.max(oldestWaitedMs, entry.waitedMs);
    }
    return { revision: this.revision(), asOf: at, items, summary: { total: all.length, byKind, oldestWaitedMs } };
  }

  /** 当前看得到的待办：没有暂时收起的那些。 */
  visible(at: number = this.now()): InboxEntry[] {
    return this.compute(at)
      .filter((entry) => entry.snoozedUntil === null || entry.snoozedUntil <= at)
      .sort(byRisk);
  }

  /** 按“类型:线程:序号”或待办 ID 找一项，不管它此刻是否被收起。 */
  find(key: string, at: number = this.now()): InboxEntry | null {
    return this.compute(at).find((entry) => entry.key === key) ?? null;
  }

  /** 稍后处理：到点重新出现（FR-INB-08）。线程该等的还在等，只是先从首屏收起来。 */
  snooze(key: string, until: number, at?: number): SnoozeResult {
    const now = at ?? this.now();
    const entry = this.find(key, now);
    if (entry === null) return { ok: false, code: 'not-found', message: '没有这一项待办' };
    if (!Number.isInteger(until) || until <= now) return { ok: false, code: 'invalid-until', message: '重新出现的时刻必须在将来' };
    writeIn(this.db, () => {
      this.db.raw
        .prepare(
          `INSERT INTO inbox_snoozes (item_key, snoozed_at, until_at) VALUES (?, ?, ?)
           ON CONFLICT(item_key) DO UPDATE SET snoozed_at = excluded.snoozed_at, until_at = excluded.until_at`,
        )
        .run(key, now, until);
    });
    this.refresh(now);
    return { ok: true, entry: { ...entry, snoozedUntil: until } };
  }

  /** 取消“稍后处理”，立刻回到首屏。 */
  unsnooze(key: string, at?: number): boolean {
    const removed = writeIn(this.db, () => Number(this.db.raw.prepare('DELETE FROM inbox_snoozes WHERE item_key = ?').run(key).changes) > 0);
    if (removed) this.refresh(at ?? this.now());
    return removed;
  }

  /**
   * 把一项状态类待办（待审查、失败）从首屏去掉。同一件事不再出现；线程进入新的状态才算新的一件事。
   * 审批与提问不能这样去掉：它们必须被答复（FR-PRM-03）。
   */
  dismiss(key: string, at?: number): DismissResult {
    const now = at ?? this.now();
    const entry = this.find(key, now);
    if (entry === null) return { ok: false, code: 'not-found', message: '没有这一项待办' };
    if (entry.action === 'respond') return { ok: false, code: 'not-dismissible', message: '审批与提问必须答复，不能直接略过' };
    writeIn(this.db, () => {
      this.db.raw
        .prepare('INSERT INTO inbox_dismissals (item_key, dismissed_at) VALUES (?, ?) ON CONFLICT(item_key) DO NOTHING')
        .run(key, now);
    });
    this.refresh(now);
    return { ok: true };
  }

  // ---------- 等待超时升级出来的待办（FR-INB-10） ----------

  /**
   * 把一段“等了太久、没人管”的等待升级成一条待办。唤醒模块在超时回调里调用，
   * 记下返回的标识；线程被唤醒时再用 resolve() 把这条待办收尾。
   * 同一段等待（同一个线程、同一个开始时刻）只生成一条。输入不合法时返回 null，唤醒模块会过一阵再提醒。
   */
  raise(input: { threadId: string; reason: string; since: number; waitedMs: number; summary?: string }, at?: number): string | null {
    const now = at ?? this.now();
    const { threadId, reason, since, waitedMs } = input;
    if (!isText(threadId, 128) || !isText(reason, 128)) return null;
    if (!Number.isInteger(since) || since < 0 || since > now || !Number.isInteger(waitedMs) || waitedMs < 0) return null;
    const id = writeIn(this.db, () => {
      const open = this.db.raw
        .prepare('SELECT id FROM inbox_raised WHERE thread_id = ? AND since = ? AND resolved_at IS NULL')
        .get(threadId, since) as { id: string } | undefined;
      if (open !== undefined) return open.id;
      const created = randomUUID();
      this.db.raw
        .prepare(
          'INSERT INTO inbox_raised (id, thread_id, reason, summary, since, raised_at, resolved_at, resolution) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)',
        )
        .run(created, threadId, reason, input.summary ?? `已经等了 ${formatWaited(waitedMs)}没人管：${reason}。需要你看一眼`, since, now);
      return created;
    });
    // 由线程事务触发时，待状态和提醒一起提交后再对所有订阅者发布变更。
    if (!this.db.raw.isTransaction) this.refresh(now);
    return id;
  }

  /** 这段等待有了着落（线程被唤醒、归档或恢复）：把升级出来的待办收尾。返回是否真的收了一条。 */
  resolve(id: string, resolution: string, at?: number): boolean {
    const now = at ?? this.now();
    const changed = writeIn(this.db, () => {
      const result = this.db.raw
        .prepare('UPDATE inbox_raised SET resolved_at = ?, resolution = ? WHERE id = ? AND resolved_at IS NULL')
        .run(now, resolution, id);
      return Number(result.changes) > 0;
    });
    if (changed && !this.db.raw.isTransaction) this.refresh(now);
    return changed;
  }

  /** 把一个线程名下升级出来、还没收尾的待办全部收尾（线程归档或恢复时用）。返回收尾的条数。 */
  resolveThread(threadId: string, resolution: string, at?: number): number {
    const now = at ?? this.now();
    const rows = this.db.raw
      .prepare('SELECT id FROM inbox_raised WHERE thread_id = ? AND resolved_at IS NULL ORDER BY raised_at, id')
      .all(threadId) as unknown as { id: string }[];
    for (const row of rows) this.resolve(row.id, resolution, now);
    return rows.length;
  }

  /**
   * 首屏和「稍后处理」共用一个修订号。只有收起的内容变化时，只提示重新拉取，
   * 不把收起的项目作为首屏新增项，也不对已经收起的项目再发一次移除。
   * 接法：orchestrator.subscribe(() => board.refresh())，每次有事件提交之后对一次账。
   * 取列表（list）时也会对账，所以“稍后处理”到点重新出现会被补发出来。
   * 启动后的第一次只建立基线，不通知。
   */
  refresh(at?: number): InboxChange | null {
    const now = at ?? this.now();
    const current = new Map<string, string>();
    const snoozed = new Map<string, string>();
    let snoozedChanged = false;
    for (const entry of this.compute(now).sort(byRisk)) {
      const print = fingerprint(entry);
      if (entry.snoozedUntil !== null && entry.snoozedUntil > now) {
        snoozed.set(entry.key, print);
        if (this.seenSnoozed.get(entry.key) !== print) snoozedChanged = true;
      } else current.set(entry.key, print);
    }
    if (snoozed.size !== this.seenSnoozed.size) snoozedChanged = true;
    this.seenSnoozed = snoozed;
    if (!this.primed) {
      this.seen = current;
      this.primed = true;
      return null;
    }
    const added: string[] = [];
    const removed: string[] = [];
    const changed: string[] = [];
    for (const [key, print] of current) {
      const before = this.seen.get(key);
      if (before === undefined) added.push(key);
      else if (before !== print) changed.push(key);
    }
    for (const key of this.seen.keys()) if (!current.has(key)) removed.push(key);
    this.seen = current;
    if (!snoozedChanged && added.length === 0 && removed.length === 0 && changed.length === 0) return null;

    const revision = writeIn(this.db, () => {
      this.db.raw
        .prepare(
          `INSERT INTO inbox_revision (id, revision, updated_at) VALUES (1, 1, ?)
           ON CONFLICT(id) DO UPDATE SET revision = inbox_revision.revision + 1, updated_at = excluded.updated_at`,
        )
        .run(now);
      return this.revision();
    });
    const change: InboxChange = { revision, added, removed, changed, at: now };
    for (const listener of this.listeners) listener(change);
    return change;
  }

  // ---------- 内部 ----------

  private openRaised(): RaisedRow[] {
    return this.db.raw
      .prepare('SELECT id, thread_id, summary, since, raised_at FROM inbox_raised WHERE resolved_at IS NULL ORDER BY raised_at, id')
      .all() as unknown as RaisedRow[];
  }

  private isDismissed(key: string): boolean {
    return this.db.raw.prepare('SELECT 1 FROM inbox_dismissals WHERE item_key = ?').get(key) !== undefined;
  }

  private snoozedUntil(key: string): number | null {
    const row = this.db.raw.prepare('SELECT until_at FROM inbox_snoozes WHERE item_key = ?').get(key) as { until_at: number } | undefined;
    return row === undefined ? null : row.until_at;
  }

  /** 线程最近一次状态变化是第几个事件、发生在什么时候。键里带上它，同一件事才只有一个键。 */
  private lastState(threadId: string, review: boolean): { seq: number; at: number } | null {
    // 手动等待和验证不开始新回合。沿用真正的回合结束事件，保留稍后提醒、略过和已读状态。
    if (review) {
      const ended = this.db.raw.prepare(`SELECT seq, at, json_extract(payload, '$.reason') reason
        FROM events WHERE stream_id=? AND payload LIKE ?
        AND COALESCE(json_extract(payload, '$.reason'), '') NOT LIKE 'verify:%'
        AND COALESCE(json_extract(payload, '$.reason'), '') NOT IN ('wait:timer','wait:thread')
        AND json_extract(payload, '$.restoredFromWait') IS NULL ORDER BY seq DESC LIMIT 1`)
        .get(threadId, STATE_EVENT_PREFIX);
      return ended?.reason === 'turn:completed' ? { seq: Number(ended.seq), at: Number(ended.at) } : null;
    }
    const row = this.db.raw
      .prepare(`SELECT seq, at FROM events WHERE stream_id = ? AND payload LIKE ? ORDER BY seq DESC LIMIT 1`)
      .get(threadId, STATE_EVENT_PREFIX) as { seq: number; at: number } | undefined;
    return row === undefined ? null : row;
  }

  private defaultReviewable(thread: ThreadSummary, context: { projectRoot: string | null }): boolean {
    return context.projectRoot !== null && ((thread.state === 'idle' && (thread.stateReason === 'turn:completed' || thread.stateReason === 'verify:running')) ||
      (thread.state === 'waiting' && (thread.stateReason === 'wait:thread' || thread.stateReason === 'wait:timer')) ||
      ((thread.state === 'ready' || thread.state === 'readyUnverified') && thread.stateReason?.startsWith('verify:') === true));
  }

  /** 把内核里的线程与待办合成一份完整的待办列表（含被暂时收起的，不含被略过的）。 */
  private compute(at: number): InboxEntry[] {
    const store = this.source.store;
    const threads = new Map(store.listThreads({ includeArchived: false }).map((thread) => [thread.id, thread]));
    const projectOf = (threadId: string): string | null => {
      if (this.source.projectOf) return this.source.projectOf(threadId);
      // 每个增量都会触发对账。复用本次查询的摘要，仅在待办引用已归档等列表外线程时单独查询。
      return (threads.get(threadId) ?? store.getThread(threadId))?.projectId ?? null;
    };
    const environmentId = this.source.environment.id;
    const entries: InboxEntry[] = [];

    for (const item of store.listOpenInboxItems()) {
      const details = item.kind === 'approval' ? (this.source.approvalOf?.(item.threadId, item.requestId) ?? null) : null;
      entries.push({
        key: item.id,
        kind: item.kind,
        threadId: item.threadId,
        threadTitle: threads.get(item.threadId)?.title ?? '（线程已不存在）',
        projectRoot: projectOf(item.threadId),
        environmentId,
        // 首屏只放一句话：多行的原话压成一行，太长的截短（FR-INB-11）。线程里仍是原话。
        summary: headlineOf(item.summary).headline,
        waitedMs: Math.max(0, at - item.createdAt),
        createdAt: item.createdAt,
        action: 'respond',
        command: details?.command ?? null,
        paths: details?.paths ?? null,
        options: item.options,
        recommendedOptionId: item.kind === 'question' ? item.detail?.recommendedOptionId ?? null : null,
        agentName: details?.agentName ?? null,
        snoozedUntil: this.snoozedUntil(item.id),
      });
    }

    // 等待超时升级出来的待办（FR-INB-10）：一段等待没有唤醒源、又等了太久，提醒人来看一眼。
    for (const raised of this.openRaised()) {
      entries.push({
        key: raised.id,
        kind: 'waiting',
        threadId: raised.thread_id,
        threadTitle: threads.get(raised.thread_id)?.title ?? '（线程已不存在）',
        projectRoot: projectOf(raised.thread_id),
        environmentId,
        summary: raised.summary,
        waitedMs: Math.max(0, at - raised.since),
        createdAt: raised.raised_at,
        action: 'open',
        ...NO_DETAILS,
        snoozedUntil: this.snoozedUntil(raised.id),
      });
    }

    for (const thread of threads.values()) {
      const failed = thread.state === 'failed';
      const projectRoot = projectOf(thread.id);
      const review = !failed && (this.source.reviewable ?? this.defaultReviewable)(thread, { projectRoot });
      if (!failed && !review) continue;
      const state = this.lastState(thread.id, review && (!this.source.reviewable || thread.stateReason?.startsWith('verify:') === true));
      if (state === null) continue;
      const kind: InboxItemKind = failed ? 'failed' : 'review';
      entries.push({
        key: `${kind}:${thread.id}:${state.seq}`,
        kind,
        threadId: thread.id,
        threadTitle: thread.title,
        projectRoot,
        environmentId,
        ...(failed ? { summary: describeFailure(thread.stateReason) } : describeReview(thread.stateReason)),
        waitedMs: Math.max(0, at - state.at),
        createdAt: state.at,
        action: failed ? 'retry' : 'review',
        ...NO_DETAILS,
        snoozedUntil: this.snoozedUntil(`${kind}:${thread.id}:${state.seq}`),
      });
    }

    return entries.filter((entry) => !this.isDismissed(entry.key));
  }
}
