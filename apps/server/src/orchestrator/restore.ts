/** FR-WS-06。先核对对话，再同步复核工作树，最后才允许 Git 切换。 */
import { realpathSync } from 'node:fs';
import type { Checkpoint as PublicCheckpoint, CommandErrorCode, CommandReceipt, EventEnvelope, ThreadSummary } from '@marina/contracts';
import type { SessionRunner } from '../sessions.ts';
import type { KernelCommand } from '../validate.ts';
import type { Checkpoint } from '../workspace/checkpoints.ts';
import { sharedCheckout } from '../workspace/members.ts';
import { currentUsage } from '../workspace/usage.ts';
import { checkoutVersion, restoreIdentity, stamp, verifyTarget } from '../workspace/restore-git.ts';
import { stopIdle, type ChangeHost as RestoreHost } from './idle-session.ts';
import { positions } from './positions.ts';
import { pendingRestore, RestoreJournal } from './restore-journal.ts';
import { pendingCheckpoint } from './turn-checkpoint.ts';

type Restore = Extract<KernelCommand, { type: 'checkpoint.revert' }>;
type Block = NonNullable<PublicCheckpoint['restoreBlock']>;
type Details = Pick<PublicCheckpoint, 'restoreVersion' | 'restoreBlock'>;

const refuse = ({ commandId }: Restore, code: CommandErrorCode, message: string, data?: unknown): CommandReceipt =>
  ({ commandId, ok: false, error: { code, message, ...(data ? { data } : {}) } });

function checkout(core: RestoreHost, runner: SessionRunner, thread: ThreadSummary) {
  const id = thread.id;
  if (thread.isArchived || thread.status === 'running' || thread.status === 'waiting' || core.hasWorkspaceJob(id) ||
      runner.usesWorkspace(id) && !runner.has(id)) return { block: 'busy' as const };
  try {
    const identity = restoreIdentity(thread.cwd);
    if (!identity) return { block: 'workspace' as const };
    const record = core.modules.workspace.getWorktree(id);
    if (thread.workspace === 'worktree' && (!record || record.checkoutKey !== identity || record.path !== thread.cwd ||
        record.projectRoot !== thread.projectId || record.removedAt !== null)) return { block: 'workspace' as const };
    if (record?.installStatus === 'running' || currentUsage(core).restoreBlocked(id, realpathSync(thread.cwd))) {
      return { block: 'busy' as const };
    }
    return { identity, version: checkoutVersion(thread.cwd) };
  } catch { return { block: 'workspace' as const }; }
}

/** 对整页只做一次工作树核对。客户端只收到确认版本，没有原生会话编号。 */
function inspect(core: RestoreHost, runner: SessionRunner, thread: ThreadSummary) {
  const spec = core.store.getThreadSpec(thread.id)!;
  const history = positions(core.store.db, spec);
  const state = checkout(core, runner, thread);
  const version = stamp(thread.id, spec.driverId, spec.providerInstanceId, spec.resumeSessionId, spec.mode,
    spec.model, history.turn, state.version, thread.workspace, pendingRestore(core.store.db, thread.id)?.command_id);
  const details = (cp: Checkpoint): Details => {
    const location = history.at(cp);
    if (!location) return { restoreBlock: 'unbound' };
    if (state.block) return { restoreBlock: state.block };
    if (location.checkout !== state.identity) return { restoreBlock: 'workspace' };
    return { restoreVersion: stamp(version, cp.seq, cp.commit, cp.indexTree, location.session_id, location.provider_turn_id) };
  };
  return { spec, history, details, checkoutState: state.version };
}

const reasons: Record<Block, string> = {
  busy: '工作区有正在使用的会话、终端或任务。请先等待它们结束并关闭相关终端。',
  workspace: '原工作树已改变或 Git 正在处理其他操作。请检查后重试。',
  unbound: '该检查点没有可核实的对话位置，未改动文件。',
};

interface InProgress {
  key: string;
  controller: AbortController;
  task: Promise<CommandReceipt>;
}

export class CheckpointRestores {
  private active = new Map<string, InProgress>();
  private closing = false;
  private core: RestoreHost;
  readonly journal: RestoreJournal;

  constructor(core: RestoreHost, publish: (events: EventEnvelope[]) => void) {
    this.core = core;
    this.journal = new RestoreJournal(core, publish);
  }

  busy(id: string): boolean { return this.active.has(id); }

  async close() {
    this.closing = true;
    const jobs = [...this.active.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map(j => j.task));
  }

  details(runner: SessionRunner | null, thread: ThreadSummary | null): (cp: Checkpoint) => Details {
    if (!thread || !runner?.canFork(thread.driverId)) return () => ({});
    if (this.busy(thread.id)) return () => ({ restoreBlock: 'busy' });
    return inspect(this.core, runner, thread).details;
  }

  async run(command: Restore, runner: SessionRunner | null): Promise<CommandReceipt> {
    const { threadId: id, checkpointId, commandId } = command;
    if (!/^[1-9]\d*$/.test(checkpointId) || !Number.isSafeInteger(Number(checkpointId))) {
      return refuse(command, 'invalid_params', '检查点编号不合法');
    }
    const key = stamp(commandId, checkpointId, command.expectedVersion, command.allowShared);
    const job = this.active.get(id);
    if (job?.key === key) return job.task;
    if (job || this.closing) return refuse(command, 'conflict', '正在处理其他恢复操作或关闭主机');
    const thread = this.core.store.getThread(id);
    if (!thread) return refuse(command, 'not_found', '线程不存在');
    if (thread.isArchived || pendingCheckpoint(this.core.store.db, id) ||
        thread.workspace === 'worktree' && !this.core.modules.workspace.getWorktree(id)) {
      return refuse(command, 'conflict', '线程已归档、工作树已清理或上一个检查点尚未保存');
    }
    if (!runner?.canFork(thread.driverId)) {
      return refuse(command, 'unsupported', '此驱动不能把对话恢复到指定回合，未改动文件。');
    }
    const controller = new AbortController();
    const task = this.restore(command, runner, thread, controller.signal);
    this.active.set(id, { key, controller, task });
    try { return await task; } finally { this.active.delete(id); }
  }

  private async restore(command: Restore, runner: SessionRunner, thread: ThreadSummary, signal: AbortSignal): Promise<CommandReceipt> {
    const { threadId: id, commandId, checkpointId } = command;
    const seq = Number(checkpointId);
    const { store, modules } = this.core;
    const cp = modules.workspace.checkpoints.get(id, seq);
    if (!cp) return refuse(command, 'not_found', '检查点不存在');
    const { spec, history, details, checkoutState } = inspect(this.core, runner, thread);
    const result = details(cp);
    if (result.restoreBlock) {
      const block = result.restoreBlock;
      return refuse(command, block === 'unbound' ? 'unsupported' : 'conflict', reasons[block]);
    }
    const position = history.at(cp)!;
    if ((thread.workspace === 'root' || sharedCheckout(store.db, id)) && command.allowShared !== true) {
      return refuse(command, 'confirmation_required', '回滚会影响共用这个项目目录的所有线程，请明确确认。', { confirm: 'allowShared' });
    }
    if (!checkoutState || !command.expectedVersion || result.restoreVersion !== command.expectedVersion) {
      return refuse(command, 'conflict', '对话或工作树已变化，请重新打开检查点列表并确认。');
    }
    try { verifyTarget(spec.cwd, cp); }
    catch { return refuse(command, 'conflict', '无法核对工作树、检查点或被忽略的文件，未改动项目文件。'); }

    let branch;
    try {
      branch = await runner.forkForRollback(spec, position.session_id, position.provider_turn_id, signal);
    } catch {
      return refuse(command, 'unsupported', '提供方未确认目标回合。请核对程序版本、登录身份和会话记录，未改动项目文件。');
    }
    if (signal.aborted || !branch?.sessionId || branch.sessionId === spec.resumeSessionId ||
        branch.sessionId === position.session_id || branch.providerTurnId !== position.provider_turn_id) {
      return refuse(command, 'conflict', '无法核实会话分支，未改动项目文件。');
    }
    // 异步请求期间其他设备或编辑器可能已经改过项目。先保留原会话，直到分叉通过核对。
    const same = () => {
      const current = store.getThread(id);
      const target = modules.workspace.checkpoints.get(id, seq);
      return !signal.aborted && !!current && !!target && !pendingCheckpoint(store.db, id) &&
        inspect(this.core, runner, current).details(target).restoreVersion === command.expectedVersion;
    };
    if (!same()) return refuse(command, 'conflict', '核对会话期间工作区发生变化，请重新确认。');
    if (runner.has(id)) {
      if (!await stopIdle(this.core, id, 'checkpoint:closing', signal)) return refuse(command, 'conflict', '原会话尚未退出，未改动项目文件。');
      if (!same()) return refuse(command, 'conflict', '原会话退出时工作区发生变化，请重新确认。');
    }
    const duplicate = store.getReceipt(commandId);
    if (duplicate) return duplicate;
    const rolled = modules.workspace.rollback(id, seq, {
      providerCanRollback: true, cwd: spec.cwd, allowShared: command.allowShared,
      beforeApply: backup => this.journal.write(id, commandId, seq, branch.sessionId, backup, history.current, checkoutState),
      afterApply: () => this.journal.verified(id, commandId),
    });
    if (rolled.ok) {
      try { return this.journal.finish(id); }
      catch {
        const existing = store.getReceipt(commandId);
        if (existing) return existing;
      }
    }
    const pending = pendingRestore(store.db, id);
    if (pending) {
      this.journal.interrupted(id);
      return refuse(command, 'conflict', '恢复未完整登记，请先核对文件。恢复前的备份是检查点 ' + pending.backup + '。');
    }
    return refuse(command, 'conflict', '工作区未能通过最后核对，请检查目录和 Git 状态后重试。');
  }

}
