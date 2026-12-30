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

function compare(prev: Base, next: Base, now: number): PrEventKind[] {
  const same = prev.headSha === next.headSha;
  if (same) {
    const seen = new Set(prev.failedNames);
    next.failedNames = [...new Set([...seen, ...next.failedNames])].slice(-1000);
    next.checks = next.checks.filter(c => c.status !== 'failure' || !seen.has(c.name));
    next.required ??= prev.required;
    next.mergeable ??= prev.mergeable;
  }
  next.queued ??= prev.queued;
  next.reviewIds ??= prev.reviewIds;
  const kinds = diffSnapshots({ ...prev, checks: [] }, next, now)
    .map(event => event.kind).filter(kind => kind !== 'comment.new');
  if (next.required && (same ? prev.required === false : prev.required !== undefined)) kinds.push('checks.requiredPassed');
  if (next.queued && prev.queued === false) kinds.push('mergeQueue.entered');
  if (prev.reviewIds && next.reviewIds?.some(id => !prev.reviewIds!.includes(id))) kinds.push('review.new');
  return kinds;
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
    for (const [id, watch] of this.watches) this.activeTarget(id, watch);
    this.unsubscribe = core.subscribe(event => {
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
    return { state: !w ? 'off' : w.reason ? 'paused' : 'watching', reason: w?.reason ?? null,
      ...(parent && {wakeParent: {threadId: parent.id, title: parent.title, available: parent.available}}),
      maxWakes: w?.maxWakes ?? 6, maxFailures: w?.maxFailures ?? 8, failures: w?.failures ?? 0,
      wakes: w?.times.filter(t => t > Date.now() - hour).length ?? 0, lastPoll: w?.lastPoll ?? null,
      pending: !!w?.pending.length, snapshotId: pr.snapshot?.id ?? null };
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
    const base = baseline(pr);
    if (base.headSha !== w.base.headSha) w.pending = w.pending.filter(k => !k.startsWith('checks.'));
    const events = compare(w.base, base, now);
    w.pending = [...new Set([...w.pending, ...events])];
    w.base = base;
    w.lastPoll = now;
    w.failures = 0;
    w.times = w.times.filter(t => t > now - hour);
    const t = this.core.store.getThread(target.id)!;
    if (!w.pending.length || ['running', 'waiting', 'failed'].includes(t.status) ||
        this.core.store.listOpenInboxItems(target.id).length || (w.wakeThreadId &&
          (this.core.hasBackground(target.id) || this.core.delegation?.uncertain(target.id) || this.core.store.listOpenInboxItems(id).length))) {
      return this.save(id, w);
    }
    if (w.times.length >= w.maxWakes) return this.save(id, { ...w, reason: 'limit' });
    const text = wakeText(w.pending.map(k => labels[k]).join('、'), !!w.wakeThreadId, target.numbers, pr.id);
    w.times.push(now);
    w.pending = [];
    this.save(id, w);
    const receipt = await this.core.execute({ type: 'thread.send', threadId: target.id, commandId: 'pr-watch-' + randomUUID(), text });
    if (!receipt.ok && this.watches.get(id) === w) this.save(id, { ...w, reason: 'send' });
  }
}
