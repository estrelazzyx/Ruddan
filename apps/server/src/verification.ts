import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { RpcError, type RpcParams, type RpcResult, type VerificationInfo } from '@marina/contracts';
import { Repo, redact } from '@marina/git-core';
import type { BoundEvidence } from '@marina/review-core';
import type { Orchestrator } from './orchestrator/index.ts';
import { holdWorkspace } from './workspace/usage.ts';

async function review(...args: Parameters<typeof import('./review.ts').review>) {
  return (await import('./review.ts')).review(...args);
}

type Job = { controller: AbortController; done: Promise<void>; root: string };
type Config = Pick<VerificationInfo, 'command' | 'approved' | 'problem'> & { root: string; digest: string | null };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const fingerprint = (hash: string, digest: string | null) => createHash('sha256').update(JSON.stringify([hash, digest])).digest('hex');

/** 每个线程只保留最近一轮验证结果。启动和结束时都检查工作树，避免把旧结果当成新证据。 */
export class VerificationService {
  private readonly core: Orchestrator;
  private readonly path: () => Promise<string | undefined>;
  private readonly jobs = new Map<string, Job>();
  private readonly unsubscribe: () => void;
  private closing = false;

  constructor(core: Orchestrator, path: () => Promise<string | undefined>) {
    this.core = core;
    this.path = path;
    core.store.db.ensureSchema('verification', [
      'CREATE TABLE verification_results(thread_id TEXT PRIMARY KEY REFERENCES threads(id), result TEXT NOT NULL)',
    ]);
    // 未完成的验证不自动重跑，也不能让复验前的“通过”继续显示。
    const interrupted = core.store.db.raw.prepare(
      "SELECT id FROM threads WHERE state='idle' AND state_reason='verify:running'",
    ).all();
    for (const row of interrupted) this.unverified(String(row.id), 'skipped', '主机停止时验证中断，请重新验证');
    const saved = new Map<string, string>();
    const deferred = new Map<string, string | null>();
    this.unsubscribe = core.subscribe(({ threadId, payload }) => {
      if (payload.type === 'checkpoint.saved') saved.set(threadId, payload.checkpointId);
      if (payload.type === 'checkpoint.reverted' || payload.type === 'background.started') {
        const previous = this.read(threadId);
        if (previous && ['passed', 'failed'].includes(previous.status)) {
          this.save(threadId, { ...previous, status: 'expired', expiredAt: core.now() });
        }
      }
      if (payload.type === 'turn.started' || payload.type === 'thread.archived' || payload.type === 'checkpoint.reverted') {
        saved.delete(threadId);
        deferred.delete(threadId);
        this.jobs.get(threadId)?.controller.abort();
      }
      if (payload.type === 'background.started') this.jobs.get(threadId)?.controller.abort();
      if (payload.type === 'session.exited') deferred.delete(threadId);
      if (payload.type === 'turn.end') {
        const checkpointId = saved.get(threadId) ?? null;
        saved.delete(threadId);
        if (payload.plan) deferred.delete(threadId);
        else if (payload.reason === 'completed') deferred.set(threadId, checkpointId);
      }
      // 回合已完成时，仍在运行的独立任务可能继续写文件。最后一项结束后再验证一次。
      if (payload.type === 'thread.state' && payload.reason === 'background:running' && !deferred.has(threadId)) {
        deferred.set(threadId, null);
      }
      if (payload.type === 'thread.state' && payload.reason === 'background:incomplete') deferred.delete(threadId);
      if (payload.type === 'thread.state' && payload.reason === 'turn:completed' && deferred.has(threadId)) {
        const checkpointId = deferred.get(threadId) ?? null;
        deferred.delete(threadId);
        // 等同一事务里的排队追问落地。下一回合已开始时不在改动中的工作区执行命令。
        queueMicrotask(() => {
          if (this.closing || !this.idle(threadId)) return;
          const thread = core.store.getThread(threadId)!;
          const config = this.config(threadId, thread.cwd);
          if (!config.command) {
            if (config.problem) this.unverified(threadId, 'missing', config.problem, checkpointId);
            return;
          }
          this.start(threadId, thread.cwd, config, checkpointId);
        });
      }
    });
  }

  async close() {
    this.closing = true;
    this.unsubscribe();
    for (const job of this.jobs.values()) job.controller.abort();
    await Promise.allSettled([...this.jobs.values()].map(job => job.done));
  }

  // 归档禁止启动程序，取消或过期的结果仍需同步到线程，供恢复后显示。
  private idle(id: string, purpose: 'start' | 'record' = 'start') {
    const thread = this.core.store.getThread(id);
    return thread && (purpose === 'record' || !thread.isArchived) && !this.core.hasBackground(id) &&
      ['idle', 'ready', 'readyUnverified'].includes(thread.status);
  }

  private config(id: string, cwd: string): Config {
    const root = this.core.store.getThread(id)?.projectId ?? cwd;
    const empty = { root, command: null, approved: false, digest: null };
    try {
      const stat = lstatSync(join(cwd, 'marina.json'), { throwIfNoEntry: false });
      if (!stat) return { ...empty, problem: null };
      if (!stat.isFile() || stat.size > 65536) return { ...empty, problem: 'marina.json 必须是 64 KiB 以内的普通文件' };
      const workspace = this.core.modules.workspace;
      const loaded = workspace.loadConfig(cwd);
      if (!loaded.ok) return { ...empty, problem: redact(loaded.errors.join('；')) };
      const command = loaded.config.verify;
      const approved = !!command && workspace.commandApproval({ projectRoot: root, kind: 'verify', command }).approved;
      return { root, approved, command, digest: loaded.config.source.sha256, problem: null };
    } catch { return { ...empty, problem: '无法读取项目验证配置' }; }
  }

  private read(id: string): BoundEvidence | null {
    const row = this.core.store.db.raw.prepare('SELECT result FROM verification_results WHERE thread_id=?').get(id);
    return row ? JSON.parse(String(row.result)) as BoundEvidence : null;
  }

  private save(id: string, evidence: BoundEvidence) {
    this.core.store.db.raw.prepare('INSERT OR REPLACE INTO verification_results(thread_id,result) VALUES(?,?)').run(id, JSON.stringify(evidence));
  }

  private unverified(id: string, status: 'skipped' | 'missing', summary: string, checkpointId: string | null = null) {
    this.save(id, {
      status, generatedAt: this.core.now(), expiredAt: null, boundCheckpointId: checkpointId,
      binding: { checkpointId, fingerprint: '' },
      checks: [{ name: 'verify', command: '', status: 'skipped', durationMs: 0, summary }],
    });
    this.core.commit(id, [], { state: 'readyUnverified', reason: 'verify:' + status });
  }

  async decorate(repo: Repo, snapshot: RpcResult<'change.get'>, source: string, local: boolean) {
    const { mergeAdvice, refreshEvidence } = await import('@marina/review-core');
    const { pkg } = snapshot;
    const id = pkg.threadId;
    const previous = this.read(id);
    let hash = snapshot.hash;
    if (source !== 'uncommitted' && previous && ['passed', 'failed'].includes(previous.status)) {
      hash = (await review(repo, id, 'uncommitted')).hash;
    }
    const config = this.config(id, repo.root);
    const running = this.jobs.has(id);
    pkg.verification = { command: local ? config.command : null, approved: config.approved, running, problem: config.problem, canRun: local && !!this.idle(id) };
    if (previous) {
      const current = refreshEvidence(previous, fingerprint(hash, config.digest));
      if (current !== previous && !running && same(previous, this.read(id))) {
        this.save(id, current);
        const thread = this.core.store.getThread(id);
        if (thread?.statusReason?.startsWith('verify:') && this.idle(id, 'record')) {
          this.core.commit(id, [], { state: 'readyUnverified', reason: 'verify:expired' });
        }
      }
      const { binding: _binding, ...evidence } = current;
      pkg.evidence = evidence;
    }
    pkg.merge = this.core.hasBackground(id) ? { recommended: false, reasons: ['后台任务仍在执行，请等待任务结束后重新核对'] }
      : running ? { recommended: false, reasons: ['正在验证工作区'] }
      : pkg.evidence.status === 'missing' && (config.command || config.problem)
        ? { recommended: false, reasons: ['无验证证据'] }
        : mergeAdvice(pkg.evidence, { requireComplete: true });
  }

  control(id: string, cwd: string, input: RpcParams<'change.verify'>) {
    const config = this.config(id, cwd);
    const workspace = this.core.modules.workspace;
    if (input.action === 'cancel') {
      this.jobs.get(id)?.controller.abort();
      return;
    }
    if (input.action === 'revoke') {
      workspace.revokeApprovals(config.root, 'verify');
      for (const job of this.jobs.values()) if (job.root === config.root) job.controller.abort();
      return;
    }
    if (input.action !== 'run' && input.action !== 'approveAndRun') throw new RpcError('invalid_params', '未知的验证操作');
    if (!this.idle(id) || this.jobs.has(id) || this.closing) throw new RpcError('conflict', '请等待当前回合或验证结束');
    if (!config.command || !same(config.command, input.command)) throw new RpcError('conflict', '验证命令已改变，请刷新后核对');
    if (input.action === 'approveAndRun') {
      workspace.approveCommand({ projectRoot: config.root, kind: 'verify', command: config.command });
    } else if (!config.approved) throw new RpcError('confirmation_required', '请先批准这条验证命令');
    this.start(id, cwd, config);
  }

  private start(id: string, cwd: string, config: Config, checkpointId: string | null = null) {
    const prior = this.jobs.get(id);
    prior?.controller.abort();
    this.core.commit(id, [], { state: 'idle', reason: 'verify:running' });
    const job: Job = { controller: new AbortController(), done: Promise.resolve(), root: config.root };
    this.jobs.set(id, job);
    const release = holdWorkspace(this.core, id);
    job.done = (async () => {
      await prior?.done;
      const { signal } = job.controller;
      const { minimalEnv, missingEvidence, runVerification, threadStatusAfter, refreshEvidence } = await import('@marina/review-core');
      let result: BoundEvidence;
      try {
        signal.throwIfAborted();
        const repo = await Repo.open(cwd);
        if (realpathSync(repo.root) !== realpathSync(cwd)) throw new Error('工作目录不是仓库根目录');
        const start = await review(repo, id, 'uncommitted');
        signal.throwIfAborted();
        const env = minimalEnv();
        if (config.approved || this.config(id, cwd).approved) env.PATH = (await this.path()) ?? env.PATH;
        const binding = { checkpointId, fingerprint: fingerprint(start.hash, config.digest) };
        result = await runVerification({ cwd, env, binding, verify: config.command, redact, signal,
          isApproved: command => {
            if (signal.aborted || this.closing || !this.idle(id)) return false;
            const now = this.config(id, cwd);
            return now.approved && same(now.command, command) && now.digest === config.digest;
          },
        });
        result.checks = result.checks.map(check => ({ ...check, command: redact(check.command), summary: redact(check.summary) }));
        if (!signal.aborted && result.status !== 'skipped') {
          const end = await review(repo, id, 'uncommitted');
          result = refreshEvidence(result, fingerprint(end.hash, this.config(id, cwd).digest));
        }
      } catch {
        result = missingEvidence({ checkpointId: null, fingerprint: '' });
        result.checks = [{ name: 'verify', command: '', status: 'skipped', durationMs: 0, summary: '无法读取验证所需的 Git 工作区状态，请检查仓库和差异大小' }];
      }
      if (this.closing || this.jobs.get(id) !== job || this.core.store.getThread(id)?.statusReason !== 'verify:running') return;
      if (signal.aborted) {
        result = missingEvidence({ checkpointId: null, fingerprint: '' });
        result.status = 'skipped';
        result.checks = [{ name: 'verify', command: '', status: 'skipped', durationMs: 0, summary: '验证已取消' }];
      }
      this.save(id, result);
      if (this.idle(id, 'record')) this.core.commit(id, [], {
        state: threadStatusAfter(result),
        reason: 'verify:' + result.status,
      });
    })().catch(() => {
      if (!this.closing) console.error('[marina] 无法保存验证结果，请检查数据库');
    }).finally(() => { release(); if (this.jobs.get(id) === job) this.jobs.delete(id); });
  }
}
