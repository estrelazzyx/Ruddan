import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  RpcError, type RaceBlock, type RaceCandidate, type RaceLaneSummary, type RacePublication,
  type RaceSummary, type RpcParams, type ThreadSummary,
} from '@marina/contracts';
import { planRace, RaceError, type RacePlan } from '@marina/delegation-core';
import type { AppContext } from '../rpc.ts';
import type { Sink } from '../orchestrator/core.ts';
import { threadBlock } from '../managed.ts';
import { fingerprint, holding, view } from '../delegation/journal.ts';
import { invalid, optionalText, recordOf, textOf } from '../params.ts';
import { resolveMergeRef } from '../workspace/checkout.ts';
import { worktreeOptions } from '../workspace/git-preferences.ts';
import { readGit, runCheckoutGit } from '../workspace/git.ts';
import { requireRaceHost } from './methods.ts';
import { recoverWinner } from './publish.ts';

const ready = new WeakSet<object>();

export function only(raw: unknown, keys: readonly string[]) {
  const params = recordOf(raw);
  if (Object.keys(params).some(k => !keys.includes(k))) invalid('竞速请求中存在未支持的选项。');
  return params;
}

function candidate(raw: unknown): RaceCandidate {
  const p = only(raw, ['driverId', 'model', 'effort', 'providerInstanceId']);
  const driverId = textOf(p, 'driverId', 64);
  const model = optionalText(p, 'model', 200);
  const effort = optionalText(p, 'effort', 32);
  const providerInstanceId = optionalText(p, 'providerInstanceId');
  return { driverId, ...(model && { model }), ...(effort && { effort }), ...(providerInstanceId && { providerInstanceId }) };
}

function normalize(input: unknown): RpcParams<'race.create'> {
  const p = only(input, ['threadId', 'commandId', 'title', 'prompt', 'candidates']);
  if (!Array.isArray(p.candidates) || p.candidates.length < 2 || p.candidates.length > 4) {
    invalid('请选择 2 至 4 个不同的智能体或模型。');
  }
  const prompt = textOf(p, 'prompt', 32_000).trim();
  const title = optionalText(p, 'title', 160)?.trim() || prompt.split('\n')[0]!.slice(0, 80);
  return { threadId: textOf(p, 'threadId'), commandId: textOf(p, 'commandId'), title, prompt, candidates: p.candidates.map(candidate) };
}

type Stored = { plan: RacePlan; ids: string[]; createdAt: number };
export type Run = Stored & { summary: RaceSummary };

export class Runs {
  readonly ctx: AppContext;
  readonly thread: ThreadSummary;
  readonly service;
  readonly db;

  constructor(ctx: AppContext, threadId: string) {
    const core = ctx.orchestrator;
    if (!core.delegation) throw new RpcError('unsupported', '当前主机未启用委派。');
    const thread = core.getThread(threadId);
    if (!thread) throw new RpcError('not_found', '未找到主对话。');
    this.ctx = ctx;
    this.thread = thread;
    this.service = core.delegation;
    const { db } = core.store;
    if (!ready.has(db)) {
      db.ensureSchema('race-runs', [`
        CREATE TABLE race_runs (
          id TEXT PRIMARY KEY, parent TEXT NOT NULL REFERENCES threads(id),
          command TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL, published TEXT
        );
        CREATE INDEX race_parent ON race_runs(parent);
      `]);
      ready.add(db);
    }
    this.db = db.raw;
  }

  private blocked(count: number): RaceBlock | null {
    const core = this.ctx.orchestrator;
    const status = threadBlock(core, this.thread);
    if (status) return status;
    // rev-parse 在仓库子目录中也会成功，但工作树必须从已登记的仓库根目录建立。
    if (!this.thread.projectId || !existsSync(join(this.thread.projectId, '.git'))) return 'project';
    if (!this.service.links.eligible(this.thread.id)) return 'managed';
    if (!this.service.hasRoom(count)) return 'capacity';
    const active = this.db.prepare(`SELECT 1 FROM race_runs r JOIN json_each(r.data, '$.ids') lane
      JOIN delegation_holds h ON lane.value=h.task WHERE r.parent=? LIMIT 1`).get(this.thread.id);
    return active ? 'active' : null;
  }

  private startPoint() {
    const core = this.ctx.orchestrator;
    const root = this.thread.projectId!;
    const config = core.modules.workspace.loadConfig(root);
    if (!config.ok) throw new RpcError('invalid_params', '请先检查项目工作树设置。');
    const from = worktreeOptions(core.store.db, root, config.config).worktree.from;
    const dir = from ? root : this.thread.cwd;
    const args = ['rev-parse', '--verify', '--quiet', '--end-of-options', (from || 'HEAD') + '^{commit}'];
    return { dir, from, args };
  }

  private origin() {
    const { dir, from, args } = this.startPoint();
    try {
      const sha = runCheckoutGit(dir, args).trim();
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error('missing base');
      const ref = resolveMergeRef(dir, from) ?? from ?? sha;
      return { ref, sha };
    } catch {
      throw new RpcError('conflict', '请使用已有提交的 Git 项目，并核对工作树的起点。');
    }
  }

  create(raw: unknown, local: boolean): RaceSummary {
    const input = normalize(raw);
    const digest = fingerprint(input);
    const replay = this.db.prepare('SELECT id,digest FROM race_runs WHERE command=?').get(input.commandId);
    if (replay) {
      if (replay.digest !== digest) throw new RpcError('conflict', '同一操作编号不能发起另一场竞速。');
      return this.get(String(replay.id)).summary;
    }
    const blocked = this.blocked(input.candidates.length);
    if (blocked === 'project') throw new RpcError('conflict', '请打开有提交记录的 Git 仓库根目录。');
    if (blocked === 'managed') throw new RpcError('permission_denied', '请在普通项目主对话中发起竞速。');
    if (blocked) throw new RpcError('conflict', blocked === 'capacity' ? '委派名额不足。' :
      blocked === 'active' ? '此对话已有竞速在进行。' : '请确认项目和主对话可用。');
    const raceId = randomUUID().replaceAll('-', '');
    const base = this.origin();
    let plan: RacePlan;
    try {
      plan = planRace({
        raceId, project: this.thread.projectId!, environmentId: this.ctx.getStatus().environmentId,
        title: input.title!, prompt: input.prompt, base, requestedBy: { kind: 'human', deviceId: local ? 'local' : 'paired' },
        parentMode: this.thread.mode, mode: 'supervised',
        contestants: input.candidates.map(({ driverId, model }, n) => ({ id: 'v' + (n + 1), driverId, model })),
        checks: [{ name: 'snapshot' }],
      });
    } catch (e) {
      if (e instanceof RaceError) throw new RpcError('invalid_params', e.message);
      throw e;
    }
    const createdAt = this.ctx.orchestrator.now();
    const jobs = plan.lanes.map((lane, i) => ({
      ...input.candidates[i]!, title: plan.title + ' · ' + (lane.model || lane.driverId).slice(0, 36), prompt: lane.prompt,
      threadId: input.threadId, commandId: 'rd-race-' + raceId + '-' + lane.id, worktree: 'new' as const,
    }));
    this.service.startRace(jobs, { id: raceId, ref: base.ref, commit: base.sha }, ids => {
      this.db.prepare('INSERT INTO race_runs(id,parent,command,digest,data) VALUES(?,?,?,?,?)')
        .run(raceId, input.threadId, input.commandId, digest, JSON.stringify({ plan, ids, createdAt }));
    });
    return this.get(raceId).summary;
  }

  get(id: string): Run {
    const row = this.db.prepare('SELECT data,published FROM race_runs WHERE id=? AND parent=?').get(id, this.thread.id);
    if (!row) throw new RpcError('not_found', '此对话没有这场竞速。');
    const stored: Stored = JSON.parse(String(row.data));
    const { plan, ids, createdAt } = stored;
    let published: RacePublication | undefined;
    if (row.published) published = JSON.parse(String(row.published));
    else {
      published = recoverWinner(this.ctx, this.thread.id, id);
      if (published) this.save(id, published);
    }
    const records = ids.map(taskId => this.service.journal.byId(taskId));
    const lanes = records.map((record): RaceLaneSummary => {
      const task = view(record);
      const { driverId, model, effort, providerInstanceId } = record.input;
      return { taskId: task.taskId, state: task.state, childThreadId: task.childThreadId,
        driverId, model, effort, providerInstanceId, reason: task.reason, attemptId: task.attempts.at(-1)?.id ?? null,
        waitingForCheckpoint: task.waitingForCheckpoint };
    });
    const state = published ? 'published' : records.some(row => holding(row.task)) ? 'running' : 'finished';
    return { ...stored, summary: {
      threadId: this.thread.id, raceId: id, title: plan.title, prompt: plan.prompt, createdAt,
      base: plan.base.sha, baseRef: plan.base.ref, state, lanes, ...(published && { published }),
    } };
  }

  async list(writable: boolean) {
    let blocked = writable ? this.blocked(2) : undefined;
    if (blocked === null) {
      // 只有可发起竞速且当前空闲的项目才检查起点，不能阻塞其他对话的消息处理。
      try {
        const { dir, args } = this.startPoint();
        await readGit(dir, args);
      } catch (error) {
        blocked = error instanceof RpcError ? 'workspace' : 'project';
      }
      requireRaceHost(this.ctx);
      blocked = this.blocked(2) ?? blocked;
    }
    const ids = this.db.prepare('SELECT id FROM race_runs WHERE parent=? ORDER BY rowid DESC LIMIT 40').all(this.thread.id);
    return { races: ids.map(row => this.get(String(row.id)).summary), ...(writable && { blocked }) };
  }

  private receipt(sink: Sink, record: RacePublication) {
    const result = record.remoteState === 'sent' ? '已推送到 ' + record.remote :
      record.remoteState === 'uncertain' ? '已建本地分支，远端状态待核实' : '已建本地分支';
    sink.add(this.thread.id, { type: 'notice', message: '[Ruddan] 竞速胜出方案 · ' + record.branch + ' · ' + result });
  }

  // 本机分支已保存，推送结束后仍没有成功回执。此时才需要人核对远端。
  notifyIfUnconfirmed(record: RacePublication) {
    if (record.remoteState === 'uncertain') this.ctx.orchestrator.jobUpdate(sink => this.receipt(sink, record));
  }

  save(id: string, record: RacePublication, pushing = false) {
    const core = this.ctx.orchestrator;
    core.jobUpdate(sink => {
      const args = [id, this.thread.id];
      const current = this.db.prepare('SELECT published FROM race_runs WHERE id=? AND parent=?').get(...args);
      if (!current) throw new RpcError('not_found', '找不到这场竞速。');
      if (current.published) {
        const old = JSON.parse(String(current.published)) as RacePublication;
        if (old.head !== record.head || old.taskId !== record.taskId || old.branch !== record.branch || old.remote !== record.remote) {
          throw new RpcError('conflict', '已发布其他版本，请重新核对。');
        }
        if (old.remoteState !== 'uncertain' || record.remoteState !== 'sent') return;
      }
      this.db.prepare('UPDATE race_runs SET published=? WHERE id=? AND parent=?').run(JSON.stringify(record), ...args);
      // 推送前先持久化本地结果，保留断电恢复能力，不把中间状态当成最终结论。
      if (!pushing) this.receipt(sink, record);
    });
  }
}
