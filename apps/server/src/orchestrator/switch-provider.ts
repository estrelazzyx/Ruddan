/** FR-PRV-08。切换和首条消息一起提交，不能让另一台设备的输入抢先进入新身份。 */
import { statSync } from 'node:fs';
import { canPlanInMode, RpcError, type CommandErrorCode, type CommandReceipt, type ProviderSwitchPreview,
  type ProviderTarget, type ThreadSummary } from '@marina/contracts';
import type { SessionRunner } from '../sessions.ts';
import type { ThreadSpec } from '../store.ts';
import { effortMismatch, type KernelCommand } from '../validate.ts';
import { stamp } from '../workspace/restore-git.ts';
import { workspaceHeld } from '../workspace/usage.ts';
import { transferPlan } from '../handoff/transcript.ts';
import type { HandoffPlan } from '../handoff/types.ts';
import { pendingCheckpoint } from './turn-checkpoint.ts';
import { pendingRestore } from './restore-journal.ts';
import { stopIdle, type ChangeHost } from './idle-session.ts';
import { applyCommand } from './commands.ts';
import { prepareMessage } from './send-context.ts';
import { Sink } from './core.ts';
import type { OrchestratorDeps } from './index.ts';

type Change = Extract<KernelCommand, { type: 'thread.switchProvider' }>;
type Launch = Pick<OrchestratorDeps, 'resolveCommand' | 'validateLaunch' | 'normalizeCommand' | 'defaultProgram'>;
type Prepared = { preview: ProviderSwitchPreview; plan: HandoffPlan; next: ThreadSpec; from: string; recheck: () => void };
type Job = { commandId: string; controller: AbortController; task: Promise<CommandReceipt> };

class Declined extends RpcError {
  declare readonly code: CommandErrorCode;
  constructor(code: CommandErrorCode, reason: string) { super(code, reason); }
}
const stale = () => new Declined('conflict', '对话、智能体或工作目录已变更，请重新核对切换预览。');
const reject = (commandId: string, code: CommandErrorCode, message: string): CommandReceipt =>
  ({ commandId, ok: false, error: { code, message } });

function fileVersion(path: string, folder = false) {
  try {
    const s = statSync(path, { bigint: true });
    if (folder ? s.isDirectory() : s.isFile()) {
      return [s.dev, s.ino, s.birthtimeNs, ...folder ? [] : [s.ctimeNs, s.mtimeNs, s.size]].map(String);
    }
  } catch { /* 不将用户程序或实例主目录路径带给设备 */ }
  throw new Declined('not_found', folder ? '原工作目录不可用' : '目标程序不可用，请检查本机设置');
}

function source(core: ChangeHost, runner: SessionRunner, id: string) {
  const { store, modules } = core;
  const thread = store.getThread(id);
  const spec = store.getThreadSpec(id);
  if (!thread || !spec) throw new Declined('not_found', '线程不存在');
  if (core.capabilities(thread.driverId)?.output !== 'structured') {
    throw new Declined('unsupported', '原始终端无法安全转交对话');
  }
  const worktree = thread.workspace === 'worktree' ? modules.workspace.getWorktree(id) : null;
  if (thread.isArchived || (thread.workspace === 'worktree' && (!worktree || worktree.path !== spec.cwd)) ||
      pendingCheckpoint(store.db, id) || pendingRestore(store.db, id)) {
    throw new Declined('conflict', '请先核对归档、工作树或待恢复的检查点');
  }
  if (thread.status === 'running' || thread.status === 'waiting' || core.hasWorkspaceJob(id) || workspaceHeld(core, id) ||
      runner.usesWorkspace(id) && !runner.has(id) || worktree?.installStatus === 'running' ||
      modules.threads.queue.pending(id).length || store.db.raw.prepare(
        "SELECT 1 FROM outbox_effects WHERE thread_id=? AND status='pending' LIMIT 1").get(id) ||
      store.db.raw.prepare('SELECT 1 FROM inbox_items WHERE thread_id=? AND resolved_at IS NULL LIMIT 1').get(id)) {
    throw new Declined('conflict', '请先结束当前任务并处理待办或排队消息');
  }
  return { thread, spec };
}

// 关闭旧的空闲进程本身会追加状态和退出通知。其余变化都让用户之前的选择失效。
function revision(core: ChangeHost, thread: ThreadSummary, spec: ThreadSpec, target: ProviderTarget): string {
  const row = core.store.db.raw.prepare(
    "SELECT seq FROM events WHERE stream_id=? AND payload NOT GLOB '{\"type\":\"thread.state\",*' " +
    "AND payload NOT GLOB '{\"type\":\"session.exited\",*' ORDER BY seq DESC LIMIT 1"
  ).get(thread.id);
  const profile = target.instanceId ? core.modules.profiles?.find(target.instanceId) : null;
  return stamp(thread.id, row?.seq, spec, fileVersion(spec.cwd, true), target, profile?.updatedAt);
}

function description(core: ChangeHost, driverId: string, instanceId?: string | null): string {
  if (!instanceId) return driverId;
  const label = core.modules.profiles?.label(instanceId);
  return label ? driverId + ' · ' + label : driverId;
}

export class ProviderChanges {
  private readonly core: ChangeHost;
  private readonly launch: Launch;
  private readonly publish: (sink: Sink) => void;
  private readonly active = new Map<string, Job>();
  private closing = false;

  constructor(core: ChangeHost, launch: Launch, publish: (sink: Sink) => void) {
    this.core = core;
    this.launch = launch;
    this.publish = publish;
  }

  busy(id: string) { return this.active.has(id); }

  async close() {
    this.closing = true;
    const jobs = [...this.active.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map(j => j.task));
  }

  async preview(id: string, target: ProviderTarget, runner: SessionRunner | null): Promise<ProviderSwitchPreview> {
    if (!runner || this.closing || this.busy(id)) throw new Declined('conflict', '当前无法切换，请稍后重试');
    return (await this.prepare(id, target, runner)).preview;
  }

  private async prepare(id: string, target: ProviderTarget, runner: SessionRunner): Promise<Prepared> {
    if (this.closing) throw stale();
    const core = this.core;
    const { spec, thread } = source(core, runner, id);
    const before = revision(core, thread, spec, target);
    const { driverId, instanceId, model, history, maxChars } = target;
    const caps = core.capabilities(driverId);
    if (!caps || caps.output !== 'structured') throw new Declined('unsupported', '请选择支持结构化对话的智能体');
    if (target.effort && !caps.supportsTurnEffort) throw new Declined('unsupported', '目标智能体不支持设置推理强度');
    const issue = effortMismatch(driverId, model, target.effort);
    if (issue) throw new Declined('unsupported', issue);
    if (model && !caps.supportsModelSelection) throw new Declined('unsupported', '目标智能体不支持指定模型');
    const same = spec.driverId === driverId && (spec.providerInstanceId ?? null) === instanceId;
    if (same && spec.model === model && history === 'auto') {
      throw new Declined('invalid_params', '请更换智能体、实例或模型');
    }
    const mode = caps.permissionModes.includes(spec.mode) ? spec.mode : 'supervised';
    if (caps.permissionModes.length && !caps.permissionModes.includes(mode)) {
      throw new Declined('unsupported', '目标智能体无法在当前权限或监督模式下使用');
    }
    let command: string[];
    let env: Record<string, string> | null;
    if (same) {
      // 只改模型时保留创建时固定的程序和环境。不能用最近修改的实例配置替换正在用的配置。
      command = spec.command;
      env = spec.env;
    } else if (instanceId) {
      const profile = core.modules.profiles?.find(instanceId);
      if (!profile?.program || profile.driverId !== driverId) throw new Declined('not_found', '目标实例不可用');
      command = [profile.program, ...profile.args];
      env = { ...profile.env };
    } else {
      const binary = this.launch.defaultProgram?.(driverId);
      if (!binary) throw new Declined('unsupported', '该智能体需要选择一个已配置的实例');
      command = [binary];
      env = null;
    }
    const invalid = this.launch.validateLaunch?.(driverId, command, env ?? undefined);
    if (invalid) throw new Declined('invalid_params', invalid);
    if (model && command.slice(1).some(arg => arg === '--model' || arg.startsWith('--model='))) {
      throw new Declined('invalid_params', '启动参数已经固定模型，请在实例设置中核对');
    }
    const native = same && history === 'auto' && !!spec.resumeSessionId && caps.supportsResume;
    const normalized = same ? command : this.launch.normalizeCommand?.(driverId, command) ?? command;
    const resolved = await this.launch.resolveCommand(normalized);
    if (this.closing) throw stale();
    if (!resolved || !resolved.command[0]) throw new Declined('not_found', '没有找到目标程序，请在本机检查程序路径');
    const latest = source(core, runner, id);
    if (before !== revision(core, latest.thread, latest.spec, target)) throw stale();
    const next: ThreadSpec = { id, driverId, providerInstanceId: instanceId, command: resolved.command,
      cwd: spec.cwd, env, model, ...(target.effort ? { effort: target.effort } : {}), mode, resumeSessionId: native ? spec.resumeSessionId : null };
    const checkIdentity = () => {
      if (!instanceId) return;
      try { core.modules.profiles?.environment?.(next); }
      catch { throw new Declined('conflict', '目标身份目录不可用，请在本机重新核对'); }
    };
    checkIdentity();
    const plan: HandoffPlan = native ? { mode: 'native', context: null, stats: null, message: '' }
      : history === 'fresh' ? { mode: 'none', context: null, stats: null, message: '' }
      : transferPlan(core.store.db, id, latest.thread.lastSeq, maxChars);
    const label = description(core, driverId, instanceId);
    const digest = (rev: string) => stamp(rev, next, fileVersion(next.command[0]!), plan.mode, plan.context, label);
    const version = digest(before);
    // 即便最后一次 prepare 已返回，await 和提交之间仍可能有事件、归档或实例更新。
    const recheck = () => {
      const current = source(core, runner, id);
      if (digest(revision(core, current.thread, current.spec, target)) !== version) throw stale();
      checkIdentity();
    };
    return { next, plan, recheck, from: description(core, spec.driverId, spec.providerInstanceId),
      preview: { version, label, mode, history: plan.mode, context: plan.context, stats: plan.stats,
        supportsImages: caps.supportsImageInput, supportsPlan: canPlanInMode(caps,mode) } };
  }

  async run(change: Change, runner: SessionRunner | null): Promise<CommandReceipt> {
    const { threadId: id, commandId } = change;
    const job = this.active.get(id);
    if (job?.commandId === commandId) return job.task;
    if (!runner || job || this.closing) return reject(commandId, 'conflict', '正在切换智能体，请稍后再试');
    const controller = new AbortController();
    const task = this.apply(change, runner, controller.signal);
    this.active.set(id, { controller, commandId, task });
    try { return await task; } finally { this.active.delete(id); }
  }

  private async apply(change: Change, runner: SessionRunner, signal: AbortSignal): Promise<CommandReceipt> {
    const { threadId: id, commandId, target, expectedVersion, text, files, mentions } = change;
    const { store } = this.core;
    try {
      let prepared = await this.prepare(id, target, runner);
      if (signal.aborted || prepared.preview.version !== expectedVersion) throw stale();
      const send = {type:'thread.send' as const, commandId, threadId:id, text, files, mentions, workMode:change.workMode};
      if (runner.has(id)) {
        prepared.recheck();
        const origin = store.getThread(id);
        if (!origin) throw stale();
        const { driverId, model, mode } = prepared.next;
        const check = prepareMessage(this.core, { ...origin, driverId, model, mode }, send, true, prepared.plan.mode === 'none');
        if ('error' in check) throw new Declined(check.error.code,check.error.message);
        if (!await stopIdle(this.core, id, 'provider:changing', signal)) throw new Declined('conflict', '原会话尚未退出');
        prepared = await this.prepare(id, target, runner);
      }
      if (signal.aborted || prepared.preview.version !== expectedVersion) throw stale();
      const prior = store.getReceipt(commandId);
      if (prior) return prior;
      const { next, from, preview, plan } = prepared;
      const { sink, receipt } = store.transaction(tx => {
        prepared.recheck();
        const sink = new Sink(tx, this.core.now());
        tx.setProvider(next);
        sink.add(id, { type: 'thread.providerChanged', from, to: preview.label, model: next.model,
          history: plan.mode, contextChars: plan.context?.length ?? 0 });
        const receipt = applyCommand(this.core, tx, send, null, null, sink, plan);
        // 发送验证失败时一并撤销新身份、事件和模式更改。
        if (!receipt.ok) throw new Declined(receipt.error.code, receipt.error.message);
        tx.putReceipt(commandId, receipt);
        return { sink, receipt };
      });
      this.publish(sink);
      runner.pump();
      return receipt;
    } catch (error) {
      if (error instanceof Declined) return reject(commandId, error.code, error.message);
      throw error;
    }
  }
}
