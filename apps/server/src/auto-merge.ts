import { randomUUID } from 'node:crypto';
import { RpcError, type AutoMergeReason, type AutoMergeStatus } from '@marina/contracts';
import type { Orchestrator } from './orchestrator/index.ts';
import { appendAudit } from './permissions/audit.ts';

type Status = Exclude<AutoMergeStatus, { state: 'off' }>;
export type Attempt = (claim: () => boolean, active: () => boolean) =>
  Promise<'waiting-checks' | 'waiting-platform' | 'merged' | AutoMergeReason>;
type Job = { status: Status; attempt: Attempt; detail: string };

// 授权只存在于当前服务进程。终态仅留展示数据，不保留可再次提交的回调。
export class AutoMergeQueue {
  private readonly core: Orchestrator;
  private readonly jobs = new Map<string, Job>();
  private readonly finished = new Map<string, Status>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly unsubscribe: () => void;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(core: Orchestrator) {
    this.core = core;
    this.unsubscribe = core.subscribe(event => {
      if (event.payload.type === 'thread.archived' || event.payload.type === 'background.started') this.invalidate(event.threadId);
    });
  }

  status(id: string): AutoMergeStatus {
    const status = this.jobs.get(id)?.status ?? this.finished.get(id);
    return status ? { ...status } : { state: 'off' };
  }

  usesWorkspace(id: string): boolean {
    return this.jobs.has(id) || this.pending.has(id);
  }

  assertAvailable(id: string, url: string) {
    if (this.closed || this.jobs.has(id) || [...this.jobs.values()].some(job => job.status.url.toLowerCase() === url.toLowerCase())) {
      throw new RpcError('conflict', '已有自动合并任务，请先查看或取消');
    }
  }

  private audit(id: string, job: Job, reason?: AutoMergeReason) {
    const thread = this.core.getThread(id);
    if (!thread) return;
    appendAudit(this.core.store.db, {
      threadId: id, actorKind: !reason || reason === 'cancelled' ? 'user' : 'system', actor: 'local',
      action: reason ? 'auto-merge-stopped' : 'auto-merge-started', mode: thread.mode, at: Date.now(),
      detail: JSON.stringify({ ...JSON.parse(job.detail), jobId: job.status.jobId, expiresAt: job.status.expiresAt, reason }),
    });
  }

  arm(id: string, target: Pick<Status, 'url' | 'head' | 'base' | 'squash' | 'expiresAt'>, detail: string, attempt: Attempt) {
    this.assertAvailable(id, target.url);
    const job: Job = { attempt, detail, status: { ...target, jobId: randomUUID(), state: 'waiting', lastPoll: null, failures: 0, reason: null, waitingOn: null } };
    this.audit(id, job);
    this.finished.delete(id);
    this.jobs.set(id, job);
    this.timer ??= setInterval(() => { void this.tick().catch(() => console.error('[marina] 自动合并检查失败')); }, 60000);
    this.timer.unref();
    return this.status(id);
  }

  private finish(id: string, job: Job, reason: AutoMergeReason | null) {
    if (this.jobs.get(id) !== job) return;
    this.jobs.delete(id);
    if (!this.jobs.size) { clearInterval(this.timer); this.timer = undefined; }
    this.finished.set(id, { ...job.status, state: reason ? 'stopped' : 'merged', reason, waitingOn: null });
    if (this.finished.size > 200) this.finished.delete(this.finished.keys().next().value!);
    if (reason) this.audit(id, job, reason);
  }

  cancel(id: string, jobId: string) {
    const job = this.jobs.get(id);
    if (!job || job.status.jobId !== jobId) throw new RpcError('conflict', '自动合并任务已变化，请刷新');
    if (job.status.state !== 'waiting') throw new RpcError('conflict', '合并请求已提交，请同步 PR 核对结果');
    this.finish(id, job, 'cancelled');
    return this.status(id);
  }

  invalidate(id: string) {
    const job = this.jobs.get(id);
    if (job?.status.state === 'waiting') this.finish(id, job, 'changed');
  }

  private async poll(id: string, job: Job, now: number) {
    const status = job.status;
    if (now >= status.expiresAt) return this.finish(id, job, 'expired');
    status.lastPoll = now;
    // 最后一次异步校验后、发出 PUT 前同步领取一次授权。取消和超时可使在途读取失效。
    const active = () => {
      if (this.closed || this.jobs.get(id) !== job || status.state !== 'waiting') return false;
      if (Date.now() >= status.expiresAt) { this.finish(id, job, 'expired'); return false; }
      return true;
    };
    const claim = () => {
      if (!active()) return false;
      status.waitingOn = null;
      status.state = 'submitting';
      return true;
    };
    let outcome: Awaited<ReturnType<Attempt>>;
    try { outcome = await job.attempt(claim, active); }
    catch { outcome = status.state === 'submitting' ? 'uncertain' : 'workspace'; }
    if (this.jobs.get(id) !== job) return;
    if (status.state === 'submitting') {
      return this.finish(id, job, outcome === 'merged' ? null : outcome === 'rejected' ? 'rejected' : 'uncertain');
    }
    if (!active()) return;
    if (outcome === 'read' && ++status.failures < 3) { status.waitingOn = null; return; }
    if (outcome === 'waiting-checks' || outcome === 'waiting-platform') {
      status.failures = 0;
      status.waitingOn = outcome === 'waiting-checks' ? 'checks' : 'platform';
      return;
    }
    this.finish(id, job, outcome === 'merged' ? 'changed' : outcome);
  }

  async tick(now = Date.now()) {
    for (const [id, job] of [...this.jobs]) {
      if (this.closed || this.pending.has(id) || this.jobs.get(id) !== job) continue;
      const task = this.poll(id, job, now);
      this.pending.set(id, task);
      try { await task; } finally { this.pending.delete(id); }
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.unsubscribe();
    for (const [id, job] of this.jobs) if (job.status.state === 'waiting') this.finish(id, job, 'shutdown');
    await Promise.allSettled(this.pending.values());
  }
}
