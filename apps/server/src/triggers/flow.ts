import { randomUUID } from 'node:crypto';
import type { TriggerFlow, TriggerRule, TriggerRun, TriggerRunState, TriggerTrace } from '@marina/contracts';
import { assertHumanInitiated, type TriggerActor } from '@marina/trigger-core';
import { invalid, textOf } from '../params.ts';
import { checked } from './rules.ts';
import { conflict, type StoredRule, type TriggerRepository } from './repository.ts';

type RecordFlow = {
  rootId: string; ruleId: string; revision: string; token: string; runId: string;
  phase: 'agent' | 'verify' | 'approval' | 'finishing' | 'done'; total: number; trace: string; proof: string | null;
};
type Agent = Pick<TriggerRun, 'threadId' | 'state'>;
export type Evidence = (threadId: string) => Promise<{ passed: string } | 'failed' | 'waiting'>;
type Action = 'check' | 'proceed' | 'deny';
const traceOf = (row: RecordFlow) => JSON.parse(row.trace) as TriggerTrace[];
function queuedAgent({ driverId, model, effort }: Pick<TriggerRule, 'driverId' | 'model' | 'effort'>): TriggerTrace {
  return { kind: 'agent', threadId: null, state: 'queued', driverId, model, effort };
}

/** 一次触发是一条独立链。过渡和下一条受监督消息的入队共用同一事务，不持久化外部报文。 */
export class TriggerFlows {
  private readonly repo: TriggerRepository;
  private readonly db;
  constructor(repo: TriggerRepository) {
    this.repo = repo;
    this.db = repo.db;
    repo.core.store.db.ensureSchema('trigger_flows', [`
      CREATE TABLE trigger_flows (
        rootId TEXT PRIMARY KEY, ruleId TEXT NOT NULL, revision TEXT NOT NULL, token TEXT NOT NULL,
        runId TEXT UNIQUE, phase TEXT NOT NULL, total INTEGER NOT NULL, trace TEXT NOT NULL, proof TEXT
      );
      CREATE INDEX flow_open ON trigger_flows(ruleId) WHERE phase!='done';
      DROP INDEX trigger_schedule;
      CREATE UNIQUE INDEX trigger_schedule ON trigger_runs(ruleId,revision,scheduledAt)
        WHERE kind IN ('scheduled','catchUp');
    `]);
  }

  attach(item: StoredRule, id: string) {
    if (!item.rule.steps?.length) return;
    this.db.prepare('INSERT INTO trigger_flows VALUES(?,?,?,?,?,?,?,?,NULL)').run(id, item.id, item.revision,
      randomUUID(), id, 'agent', 1 + item.rule.steps.length, JSON.stringify([queuedAgent(item.rule)]));
  }

  private get(root: string) {
    return this.db.prepare('SELECT * FROM trigger_flows WHERE rootId=?').get(root) as RecordFlow | undefined;
  }

  private agent(row: RecordFlow) {
    return this.db.prepare('SELECT state,threadId FROM trigger_runs WHERE id=?').get(row.runId) as Agent | undefined;
  }

  private persist(row: RecordFlow, trace: TriggerTrace[], phase: RecordFlow['phase']) {
    const changed = this.db.prepare(`UPDATE trigger_flows SET token=?,runId=?,phase=?,trace=?,proof=?
      WHERE rootId=? AND token=? AND phase!='done'`)
      .run(randomUUID(), row.runId, phase, JSON.stringify(trace), row.proof, row.rootId, row.token);
    if (!changed.changes) throw conflict();
  }

  private end(row: RecordFlow, trace: TriggerTrace[], state: TriggerRunState) {
    trace.at(-1)!.state = state;
    this.persist(row, trace, 'done');
  }

  cancel(id: string) {
    const rows = this.db.prepare("SELECT * FROM trigger_flows WHERE ruleId=? AND phase!='done'").all(id);
    for (const row of rows as RecordFlow[]) {
      if (row.phase === 'finishing') continue;
      const trace = traceOf(row);
      if (row.phase === 'agent') {
        const agent = this.agent(row);
        if (agent) Object.assign(trace.at(-1)!, agent);
        // 停用只撤回未送达的步骤。保留正在执行或等候答复的首轮，仍计入并发上限。
        if (agent?.state === 'running' || agent?.state === 'waiting') {
          this.persist(row, trace, 'finishing');
          continue;
        }
        if (agent && agent.state !== 'queued' && agent.state !== 'checking') {
          this.end(row, trace, agent.state);
          continue;
        }
      }
      this.end(row, trace, 'cancelled');
    }
  }

  view(run: TriggerRun) {
    const row = this.get(run.id);
    if (!row) return run;
    const trace = traceOf(row);
    const tail = trace.at(-1)!;
    const flow: TriggerFlow = { total: row.total, trace };
    if (row.phase === 'agent' || row.phase === 'finishing') {
      const agent = this.agent(row);
      if (agent) Object.assign(tail, agent);
      if (row.phase === 'agent' && tail.state === 'completed') tail.state = 'running';
    } else if (row.phase === 'done' && tail.kind === 'agent' && tail.state === 'cancelled' && tail.threadId) {
      // 旧版停用时会把正在执行的步骤直接记为取消。只读回同一条对话的结果，不恢复调度。
      const agent = this.agent(row);
      if (agent?.threadId === tail.threadId && agent.state !== 'queued' && agent.state !== 'checking') {
        tail.state = agent.state;
      }
    } else if (row.phase === 'approval' || row.phase === 'verify') {
      const item = this.repo.live(row.ruleId, row.revision);
      const step = item?.rule.steps?.[trace.length - 2];
      if (step?.kind === row.phase) flow.pending = { kind: row.phase, token: row.token,
        ...(step.kind === 'approval' ? { prompt: step.prompt } : {}) };
    }
    if (trace.length < row.total && (row.phase === 'finishing' || row.phase === 'done') &&
      (tail.state === 'running' || tail.state === 'waiting' || tail.state === 'completed')) flow.remainingCancelled = true;
    const state = flow.remainingCancelled && tail.state === 'completed' ? 'cancelled' : tail.state;
    return { ...run, flow, state, threadId: tail.threadId ?? run.threadId };
  }

  /** 后续智能体仅使用规则中由本机选定的目标。上一步的模型、账号和输入不向下继承。 */
  target(item: StoredRule, id: string): TriggerRule {
    const row = this.db.prepare("SELECT * FROM trigger_flows WHERE runId=? AND phase='agent'").get(id) as RecordFlow | undefined;
    if (!row || row.ruleId !== item.id || row.revision !== item.revision) throw conflict();
    const step = item.rule.steps?.[traceOf(row).length - 2];
    if (step?.kind !== 'agent') throw conflict();
    return { ...item.rule, driverId: step.driverId, providerInstanceId: step.providerInstanceId,
      model: step.model, effort: step.effort, prompt: step.prompt };
  }

  private unchanged(id: string, project: string) {
    const thread = this.repo.core.store.getThread(id);
    return !!thread && !thread.isArchived && thread.projectId === project && thread.cwd === project &&
      !this.repo.core.hasBackground(id) && this.db.prepare('SELECT turn_count FROM threads WHERE id=?').get(id)?.turn_count === 1;
  }

  /** 初次批准与真正创建下个对话之间，进程可能重启，程序查找或工作目录准备也可能耗时。 */
  async recheck(item: StoredRule, id: string, evidence: Evidence) {
    const row = this.db.prepare("SELECT * FROM trigger_flows WHERE runId=? AND phase='agent'").get(id) as RecordFlow | undefined;
    if (!row || row.ruleId !== item.id || row.revision !== item.revision) return false;
    const prior = traceOf(row).slice(0, -1).findLast(step => step.kind === 'agent')?.threadId;
    if (!prior || !this.unchanged(prior, item.rule.projectId)) return false;
    if (row.proof) {
      const fresh = await evidence(prior);
      if (typeof fresh !== 'object' || fresh.passed !== row.proof) return false;
    }
    return this.get(row.rootId)?.token === row.token && this.unchanged(prior, item.rule.projectId);
  }

  private next(row: RecordFlow, trace: TriggerTrace[], item: StoredRule, at: number) {
    const step = item.rule.steps?.[trace.length - 1];
    const tail = trace.at(-1)!;
    if (!step) return this.end(row, trace, 'completed');
    if (step.kind === 'agent') {
      row.runId = randomUUID();
      this.db.prepare(`INSERT INTO trigger_runs(id,ruleId,revision,name,kind,scheduledAt,state)
        VALUES(?,?,?,?,'step',?,'queued')`).run(row.runId, item.id, item.revision, item.rule.name, at);
      trace.push(queuedAgent(step));
    } else trace.push({ threadId: tail.threadId, kind: step.kind, state: 'waiting' });
    this.persist(row, trace, step.kind);
  }

  /** 只认受监督任务已完成的首轮事实。未知、停止、补存中、等待工具审批均不会推进。 */
  settle(at: number) {
    return this.repo.core.store.db.transaction(() => {
      const rows = this.db.prepare(`SELECT f.* FROM trigger_flows f JOIN trigger_runs r ON r.id=f.runId
        WHERE f.phase IN ('agent','finishing') AND r.state NOT IN ('queued','checking','running','waiting')`).all() as RecordFlow[];
      const checks: string[] = [];
      for (const row of rows) {
        const trace = traceOf(row);
        const agent = this.agent(row)!;
        const item = this.repo.live(row.ruleId, row.revision);
        Object.assign(trace.at(-1)!, agent);
        if (row.phase === 'finishing') this.end(row, trace, agent.state);
        else if (!item) this.end(row, trace, 'cancelled');
        else if (agent.state !== 'completed') this.end(row, trace, agent.state);
        else if (!agent.threadId) this.end(row, trace, 'unconfirmed');
        else {
          row.proof = null;
          this.next(row, trace, item, at);
          if (trace.at(-1)?.kind === 'verify') checks.push(row.rootId);
        }
      }
      return { changed: rows.length > 0, checks };
    });
  }

  awaiting(thread?: string) {
    const sql = `SELECT f.rootId FROM trigger_flows f JOIN trigger_runs r ON r.id=f.runId
      WHERE f.phase='verify'` + (thread ? ' AND r.threadId=?' : '');
    return this.db.prepare(sql).all(...(thread ? [thread] : [])).map(row => String(row.rootId));
  }

  async check(id: string, evidence: Evidence, now: () => number) {
    const row = this.get(id);
    if (row?.phase !== 'verify') return false;
    return this.resume(row, 'check', evidence, now);
  }

  async decide(raw: unknown, actor: TriggerActor, evidence: Evidence, now: () => number) {
    const p = checked(raw, ['runId', 'token', 'decision']);
    const action = textOf(p, 'decision');
    if (action !== 'check' && action !== 'proceed' && action !== 'deny') invalid('未知的步骤操作。');
    assertHumanInitiated('approve', actor);
    const row = this.get(textOf(p, 'runId'));
    if (!row || row.token !== textOf(p,'token') ||
        (action === 'check' ? row.phase !== 'verify' : row.phase !== 'approval')) throw conflict();
    return this.resume(row, action, evidence, now);
  }

  private async resume(row: RecordFlow, action: Action, evidence: Evidence, now: () => number) {
    const trace = traceOf(row);
    const last = trace.at(-1)!;
    if (!last.threadId) throw conflict();
    const needsProof = action === 'check' || (action === 'proceed' && !!row.proof);
    const verdict = needsProof ? await evidence(last.threadId) : undefined;
    return this.repo.core.store.db.transaction(() => {
      const current = this.get(row.rootId);
      const item = this.repo.live(row.ruleId, row.revision);
      if (!item || current?.token !== row.token) throw conflict();
      if (action === 'deny') this.end(row, trace, 'denied');
      else if (!this.unchanged(last.threadId!, item.rule.projectId)) this.end(row, trace, 'unconfirmed');
      else if (verdict === 'waiting' && action === 'check') return false;
      else if (verdict === 'failed') this.end(row, trace, 'failed');
      else if (needsProof && (!verdict || verdict === 'waiting' || (row.proof && row.proof !== verdict.passed))) {
        this.end(row, trace, 'unconfirmed');
      } else {
        if (verdict && typeof verdict === 'object') row.proof = verdict.passed;
        last.state = 'completed';
        this.next(row, trace, item, now());
      }
      return true;
    });
  }
}
