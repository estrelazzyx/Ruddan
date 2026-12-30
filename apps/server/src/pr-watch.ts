import { randomUUID } from 'node:crypto';
import { RpcError, type PullRequest, type RpcParams, type PrWatchStatus } from '@marina/contracts';
import { diffSnapshots, type PrEventKind, type PrSnapshot } from '@marina/trigger-core/pr-watch';
import { snapshotFromPullRequest } from '@marina/trigger-core/pr-source';
import { watchTarget, wakeText } from './pr-watch-target.ts';
import type { Orchestrator } from './orchestrator/index.ts';
async function readPr(pr: PullRequest) {
  return (await import('./pr-status.ts')).readPr(pr);
}

type Base = PrSnapshot & { failedNames: string[]; required?: boolean; queued?: boolean; reviewIds?: string[] };
type Watch = {
  wakeThreadId?: string;
  delivery?: { messageId: string; started: number; after: number };
  pendingFailures?: string[];
  url: string; base: Base; maxWakes: number; maxFailures: number; failures: number;
  times: number[]; reason: PrWatchStatus['reason']; lastPoll: number | null; pending: PrEventKind[];
};
const labels: Record<PrEventKind, string> = {
  'checks.failed': '检查失败', 'checks.requiredPassed': '必需检查全部通过', 'conflict': '出现合并冲突',
  'review.new': '有新评审', 'mergeQueue.entered': '已进入合并队列', 'comment.new': '有新评论',
};
const hour = 3_600_000;
function baseline(pr: PullRequest): Base {
  const snapshot = snapshotFromPullRequest(pr);
  if (!snapshot || !pr.snapshot) throw new RpcError('conflict', '请先同步 PR');
  // 仅持久化比较需要的字段，普通评论不参与唤醒。
  return { ...snapshot, commentIds: [],
    failedNames: snapshot.checks.filter(c => c.status === 'failure').map(c => c.name),
    required: pr.snapshot.requiredPassed,
    queued: pr.snapshot.inMergeQueue, reviewIds: pr.snapshot.reviewIds };
}

function compare(prev: Base, next: Base, now: number) {
  // 临时读不到 HEAD 不能视为一次新的提交。保留上一次能核实的基准。
  if (!next.headSha) {
    next.headSha = prev.headSha;
    next.checks = [];
    next.failedNames = [];
    next.required = prev.required;
  }
  const same = prev.headSha === next.headSha;
  const seen = new Set(same ? prev.failedNames : []);
  const fresh = next.failedNames.filter(name => !seen.has(name));
  next.failedNames = [...new Set([...seen, ...fresh])].slice(-1000);
  if (same) {
    next.required ??= prev.required;
    next.mergeable ??= prev.mergeable;
  }
  next.queued ??= prev.queued;
  next.reviewIds ??= prev.reviewIds;
  const checks = next.checks.filter(c => c.status !== 'failure' || !seen.has(c.name));
  const kinds = diffSnapshots({ ...prev, checks: [] }, { ...next, checks }, now)
    .map(event => event.kind).filter(kind => kind !== 'comment.new');
  if (next.required && (same ? prev.required === false : prev.required !== undefined)) kinds.push('checks.requiredPassed');
  if (next.queued && prev.queued === false) kinds.push('mergeQueue.entered');
  if (prev.reviewIds && next.reviewIds?.some(id => !prev.reviewIds!.includes(id))) kinds.push('review.new');
  return { same, kinds, fresh };
}

// 同名检查和提交状态可能同时存在。任一明确失败就保留，全部核实恢复后再移除。
function pendingFailure(w: Watch, snapshot: NonNullable<PullRequest['snapshot']>, next: Base, fresh: string[]) {
  const names = new Set(w.pendingFailures ?? (w.pending.includes('checks.failed') ? w.base.failedNames : []));
  for (const name of fresh) names.add(name);
  const current = new Set<string>(), unknown = new Set<string>();
  for (const check of snapshot.checks) {
    if (check.status === 'failed') current.add(check.name);
    if (check.status === 'unknown') unknown.add(check.name);
  }
  if (!snapshot.incomplete.includes('checks')) {
    for (const name of names) if (!current.has(name) && !unknown.has(name)) names.delete(name);
    // 等待人工处理时已经恢复、从未发出的失败不能占用本提交的提醒次数。
    // 旧记录没有逐项的待发名单，保留其原有去重范围。
    if (w.pendingFailures) {
      const cleared = new Set(w.pendingFailures.filter(name => !names.has(name)));
      next.failedNames = next.failedNames.filter(name => !cleared.has(name));
    }
  }
  if (!names.size) return false;
  w.pendingFailures = [...names];
  return w.pendingFailures.some(name => current.has(name)) || undefined;
}

/**
 * 人工审批与子任务可能耗时数轮。只报告仍成立的状态，读不全时留待下轮确认。
 * 评审是一次性事件。检查按提交与名称核对，不能用另一条已有失败代替。
 */
function reconcile(w: Watch, pr: PullRequest, now: number) {
  const next = baseline(pr);
  const snapshot = pr.snapshot!;
  const { same, kinds, fresh } = compare(w.base, next, now);
  if (!same) {
    w.pending = w.pending.filter(kind => !kind.startsWith('checks.'));
    delete w.pendingFailures;
  }
  const pending = new Set([...w.pending, ...kinds]);
  const present: Record<PrEventKind, boolean | undefined> = {
    'checks.failed': snapshot.head && pending.has('checks.failed') ? pendingFailure(w, snapshot, next, fresh) : undefined,
    'checks.requiredPassed': snapshot.head ? snapshot.requiredPassed : undefined,
    'conflict': pr.hasConflicts ?? undefined, 'mergeQueue.entered': snapshot.inMergeQueue,
    'review.new': true, 'comment.new': false,
  };
  w.base = next;
  w.pending = [...pending].filter(kind => present[kind] !== false);
  if (!w.pending.includes('checks.failed')) delete w.pendingFailures;
  return w.pending.filter(kind => present[kind] === true);
}

function unchanged(a: PullRequest, b: PullRequest) {
  const stable = (p: PullRequest) => JSON.stringify({ ...p, snapshot: { ...p.snapshot, id: '', at: 0 } });
  return stable(a) === stable(b);
}

/** 每条线程独立记录监视基线和止损窗口。网络等待期间停用、换 PR 或重设配置都会让旧结果失效。 */
export class PrMonitor {
  private readonly core: Orchestrator;
  private readonly fetch: (pr: PullRequest) => Promise<PullRequest>;
  private readonly watches = new Map<string, Watch>();
  private readonly busy = new Set<string>();
  private readonly unsubscribe: () => void;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(core: Orchestrator, fetchPr: (pr: PullRequest) => Promise<PullRequest> = readPr) {
    this.core = core;
    this.fetch = fetchPr;
    const db = core.store.db;
    db.ensureSchema('pr-watch', ['CREATE TABLE pr_watch (thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, data TEXT NOT NULL)']);
    for (const row of db.raw.prepare('SELECT * FROM pr_watch').all()) {
      this.watches.set(String(row.thread_id), JSON.parse(String(row.data)) as Watch);
    }
    for (const [id, watch] of this.watches) {
      // 编排器的恢复早于本服务。只接受同一接收对话、同一条消息的已提交回执。
      if (watch.delivery) {
        const { messageId, after } = watch.delivery;
        const receipt = db.raw.prepare(`SELECT json_extract(payload,'$.state') AS state FROM events
          WHERE stream_id=? AND seq>? AND json_extract(payload,'$.type')='message.delivery'
          AND json_extract(payload,'$.messageId')=? ORDER BY seq DESC LIMIT 1`).get(watch.wakeThreadId ?? id, after, messageId);
        this.settle(id, watch, receipt?.state === 'sent' || receipt?.state === 'failed' ? receipt.state : 'unconfirmed');
      }
      this.activeTarget(id, watch);
    }
    this.unsubscribe = core.subscribe(event => {
      if (event.payload.type === 'message.delivery') {
        const { messageId, state } = event.payload;
        if (!messageId.startsWith('pr-watch-')) return;
        for (const [id, watch] of this.watches) {
          if ((watch.wakeThreadId ?? id) === event.threadId && watch.delivery?.messageId === messageId) {
            this.settle(id, watch, state);
            break;
          }
        }
        return;
      }
      if (event.payload.type !== 'thread.archived' && event.payload.type !== 'thread.mode') return;
      for (const [id, watch] of this.watches) {
        if (event.threadId !== id && !watch.wakeThreadId) continue;
        if (event.payload.type === 'thread.archived' && (id === event.threadId || event.threadId === watch.wakeThreadId)) {
          this.remove(id);
        } else if (!watch.reason) this.activeTarget(id, watch);
      }
    });
  }

  start() {
    this.timer ??= setInterval(() => { void this.tick().catch(() => console.error('[marina] PR 监视处理失败')); }, 60_000);
    this.timer.unref();
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.unsubscribe();
    this.watches.clear();
  }

  private linked(id: string): PullRequest | null {
    const row = this.core.store.db.raw.prepare('SELECT pr FROM thread_pr WHERE thread_id=?').get(id);
    return row ? JSON.parse(String(row.pr)) as PullRequest : null;
  }

  usesWorkspace(id: string): boolean {
    if (this.busy.has(id) || this.watches.get(id)?.reason === null) return true;
    for (const w of this.watches.values()) if (w.wakeThreadId === id && !w.reason) return true;
    return false;
  }

  remove(id: string) {
    this.core.store.db.raw.prepare('DELETE FROM pr_watch WHERE thread_id=?').run(id);
    this.watches.delete(id);
  }

  private save(id: string, w: Watch) {
    this.core.store.db.raw.prepare('INSERT OR REPLACE INTO pr_watch VALUES (?,?)').run(id, JSON.stringify(w));
    this.watches.set(id, w);
  }

  private settle(id: string, watch: Watch, state: 'sent' | 'failed' | 'unconfirmed') {
    if (this.watches.get(id) !== watch || !watch.delivery) return;
    if (state === 'sent') watch.times.push(watch.delivery.started);
    else watch.reason = state === 'failed' ? 'send' : 'unconfirmed';
    delete watch.delivery;
    this.save(id, watch);
  }

  private activeTarget(id: string, watch: Watch) {
    if (this.watches.get(id) !== watch || watch.reason) return null;
    const target = watchTarget(this.core, id);
    // 已有子任务的旧监视没有核准新的收件人。保留用户阈值，停在此处等本机重新确认。
    if (!target || target.id !== (watch.wakeThreadId ?? id)) {
      this.save(id, { ...watch, reason: 'parent' });
    } else if (!target.available) {
      this.save(id, { ...watch, reason: 'mode' });
    } else return target;
    return null;
  }

  configure(id: string, input: RpcParams<'git.prWatch'>): PrWatchStatus {
    const pr = this.linked(id);
    if (!pr || pr.url !== input.url) throw new RpcError('conflict', '关联的 PR 已变化，请刷新');
    const target = watchTarget(this.core, id);
    const parent = target && target.id !== id ? target : null;
    if (input.action === 'start') {
      if (!target?.available) throw new RpcError('unsupported', '仅监督模式下的结构化主对话可以监视 PR');
      if (parent && !input.wakeThreadId) throw new RpcError('unsupported', '请先确认由主对话监视此 PR。');
      if (input.wakeThreadId !== parent?.id) throw new RpcError('conflict', '接收通知的主对话已变化，请刷新后核对。');
      for (const [source, watch] of this.watches) {
        if (source !== id && !watch.reason && watch.url === pr.url && (watch.wakeThreadId ?? source) === target.id) {
          throw new RpcError('conflict', '主对话已在监视此 PR，请先停止原监视。');
        }
      }
      if (pr.state !== 'open' || !pr.snapshot || input.snapshotId !== pr.snapshot.id) throw new RpcError('conflict', '请先同步开放中的 PR');
      if (![input.maxWakes, input.maxFailures].every(n => Number.isSafeInteger(n) && n >= 1 && n <= 60)) {
        throw new RpcError('invalid_params', '阈值必须是 1 到 60 的整数');
      }
      this.save(id, { url: pr.url, base: baseline(pr), wakeThreadId: parent?.id, maxWakes: input.maxWakes, maxFailures: input.maxFailures,
        failures: 0, times: [], reason: null, lastPoll: null, pending: [] });
    } else if (input.action === 'stop') this.remove(id);
    else if (input.action !== 'status') throw new RpcError('invalid_params', '未知的监视操作');
    const w = this.watches.get(id);
    const deferred = w?.pending.length && !w.reason && !w.delivery && target
      ? this.deferred(id, target.id) : undefined;
    return { state: !w ? 'off' : w.reason ? 'paused' : 'watching', reason: w?.reason ?? null,
      ...(parent && {wakeParent: {threadId: parent.id, title: parent.title, available: parent.available}}),
      maxWakes: w?.maxWakes ?? 6, maxFailures: w?.maxFailures ?? 8, failures: w?.failures ?? 0,
      wakes: w?.times.filter(t => t > Date.now() - hour).length ?? 0, lastPoll: w?.lastPoll ?? null,
      ...(w?.delivery && {awaitingDelivery: true}), ...(deferred && {deferred}),
      pending: !!w?.pending.length, snapshotId: pr.snapshot?.id ?? null };
  }

  private deferred(id: string, target: string): PrWatchStatus['deferred'] {
    const thread = this.core.store.getThread(target);
    if (!thread) return 'unavailable';
    if (target !== id && this.core.store.listOpenInboxItems(id).length) return 'approval';
    return this.core.prWakeWait(thread);
  }

  async tick() {
    for (const [id, w] of [...this.watches]) {
      if (this.closed || w.reason || this.busy.has(id) || this.watches.get(id) !== w) continue;
      this.busy.add(id);
      try { await this.poll(id, w); } finally { this.busy.delete(id); }
    }
  }

  private async poll(id: string, w: Watch) {
    const prior = this.linked(id);
    if (!prior || prior.url !== w.url || prior.state !== 'open' || this.core.store.getThread(id)?.isArchived !== false) return this.remove(id);
    if (!this.activeTarget(id, w)) return;
    let pr: PullRequest;
    try {
      pr = await this.fetch(prior);
      if (pr.url !== w.url || !pr.snapshot) throw new Error();
    } catch {
      if (!this.activeTarget(id, w)) return;
      w.lastPoll = Date.now();
      if (++w.failures >= w.maxFailures) w.reason = 'read';
      return this.save(id, w);
    }
    const target = this.activeTarget(id, w);
    if (!target) return;
    const current = this.linked(id);
    if (current?.url !== w.url || current.snapshot?.id !== prior.snapshot?.id) return;
    if (!unchanged(prior, pr)) {
      this.core.store.db.raw.prepare('UPDATE thread_pr SET pr=? WHERE thread_id=?').run(JSON.stringify(pr), id);
      if (pr.state !== prior.state) this.core.waits.prChanged(id);
    }
    if (pr.state !== 'open') return this.remove(id);
    const now = Date.now();
    const ready = reconcile(w, pr, now);
    w.lastPoll = now;
    w.failures = 0;
    w.times = w.times.filter(t => t > now - hour);
    if (!ready.length || w.delivery || this.deferred(id, target.id)) return this.save(id, w);
    const t = this.core.store.getThread(target.id)!;
    if (w.times.length >= w.maxWakes) return this.save(id, { ...w, reason: 'limit' });
    const text = wakeText(ready.map(k => labels[k]).join('、'), !!w.wakeThreadId, target.numbers, pr.id);
    const commandId = 'pr-watch-' + randomUUID();
    // 命令受理只代表进入了本机调度，启动失败、提供方拒收和断线要以 message.delivery 为准。
    w.delivery = { messageId: commandId, started: now, after: t.lastSeq };
    w.pending = w.pending.filter(kind => !ready.includes(kind));
    if (ready.includes('checks.failed')) delete w.pendingFailures;
    this.save(id, w);
    try {
      const receipt = await this.core.execute({ type: 'thread.send', threadId: target.id, commandId, text });
      if (!receipt.ok) this.settle(id, w, 'failed');
    } catch {
      this.settle(id, w, 'unconfirmed');
    }
  }
}
