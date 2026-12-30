import { acceptPlanExit, changeGoal, readWork, writingPlan } from './work-mode.ts';
import { issueRef } from '../issues.ts';
import { awaitingProvider as scheduled } from '@marina/contracts';
/**
 * 命令裁决（DP-6）：把一条已校验的命令裁决成事件、投影变更、回执与待执行的副作用。
 * 这里全部在同一个事务里完成；有 I/O 的准备与收尾分别放在事务之前和之后。
 */
import type {
  CommandErrorCode,
  CommandReceipt,
  InboxResponse,
  PermissionMode,
  ThreadSummary,
} from '@marina/contracts';
import type { ResolvedCommand } from '../discover.ts';
import { cancelPending as cancelFollowUps, deliveryEvents, isLetter } from '../delivery.ts';
import type { InboxItem, Tx } from '../store.ts';
import { effortMismatch, type KernelCommand } from '../validate.ts';
import { resolveMode } from '../permissions/modes.ts';
import { requireSharedTree, type SharedTree } from '../workspace/members.ts';
import { beginReviewTurn } from '../workspace/checkpoints.ts';
import { pendingCheckpoint, saveTurnCheckpoint } from './turn-checkpoint.ts';
import { pendingRestore } from './restore-journal.ts';
import { closeTools } from './tool-lifecycle.ts';
import { closeBackground } from './background.ts';
import { manualWait } from '../wake/runtime.ts';
import { restoreAfterWait } from '../wake/restore.ts';
import { prepareMessage } from './send-context.ts';
import { composePrompt } from '../handoff/context.ts';
import type { HandoffPlan } from '../handoff/types.ts';
import { canSteer, closeOpenRequests, defaultTitle, isTerminal, type Core, type Sink } from './core.ts';

type CreateCommand = Extract<KernelCommand, { type: 'thread.create' }>;

export interface PreparedCreate {
  threadId: string;
  cwd: string;
  projectRoot: string | null;
  workspace: 'root' | 'worktree';
  mode: PermissionMode;
  /** 建工作树时产生的提示。 */
  warnings: string[];
  /** 线程最后没有建成时，把已经建好的工作树收走。 */
  cleanup(): Promise<void>;
}

/** 准备阶段拒绝一条命令。这不是程序错误，是给用户看的答复。 */
export class PrepareReject {
  readonly code: CommandErrorCode;
  readonly message: string;
  readonly data: unknown;

  constructor(code: CommandErrorCode, message: string, data?: unknown) {
    this.code = code;
    this.message = message;
    this.data = data;
  }
}

type Refusal = { code: CommandErrorCode; message: string; data?: unknown };

const refuse = (command: { commandId: string }, refusal: Refusal): CommandReceipt => ({
  commandId: command.commandId,
  ok: false,
  error: { code: refusal.code, message: refusal.message, ...(refusal.data === undefined ? {} : { data: refusal.data }) },
});

const accept = (command: { commandId: string }, warning: string | null = null): CommandReceipt => ({
  commandId: command.commandId,
  ok: true,
  warning,
});

/** 这条待办已经处理过：是人答的算冲突；是被收尾的（会话退出、归档、提供方撤回）就如实说它已经不在了。 */
const closedRequest = (item: InboxItem): Refusal =>
  item.resolution === 'text' || item.resolution?.startsWith('option:') === true
    ? { code: 'conflict', message: '这条请求已经答复过' }
    : { code: 'not_found', message: `这条请求已经不在了（${item.resolution ?? '已收尾'}），不能再答复` };

/**
 * 建线程之前的准备（有 I/O，所以放在事务之前）：定运行模式、必要时建工作树。
 * 事务之前做，是因为建工作树可能要问人（项目声明的命令会触发 Git hooks），而事务里不能等人。
 */
export async function prepareCreate(core: Core, command: CreateCommand, launch: ResolvedCommand,
  raceBase?: { ref: string; commit: string }, sharedTree?: SharedTree): Promise<PreparedCreate> {
  // 没有能力声明的驱动（或没登记能力表）按“什么模式都不提供”处理：线程落在 Ruddan 这一侧的监督（FR-PRM-06）。
  const capabilities = core.capabilities(command.driverId) ?? { permissionModes: [] };

  let projectRoot: string | null = null;
  let cwd: string;
  if (command.projectRoot !== undefined) {
    let project;
    try {
      project = core.modules.projects.open(command.projectRoot);
    } catch (error) {
      throw new PrepareReject('invalid_params', error instanceof Error ? error.message : '项目目录不可用');
    }
    projectRoot = project.root;
    cwd = project.root;
  } else {
    cwd = command.cwd;
  }

  // 提供方不支持的档绝不顶替：解析不出来就不建线程（FR-PRM-01、02）。
  // 一档都不提供的驱动（终端型）落在 Ruddan 这一侧的“监督”：没选、或明确选了监督，都算数（FR-PRM-06）。
  const requested = command.mode ?? null;
  const noModes = capabilities.permissionModes.length === 0;
  const mode =
    noModes && (requested === null || requested === 'supervised')
      ? { ok: true as const, mode: 'supervised' as PermissionMode, source: 'builtin' as const }
      : resolveMode({
          requested,
          // 项目可以覆盖环境级的默认模式；环境级的默认值就是设置里那一项，改它要经过设置那边的二次确认（FR-PRM-02）。
          projectDefault: projectRoot === null ? null : core.modules.permissions.projectDefault(projectRoot),
          userDefault: core.settings().defaultMode,
          capabilities,
        });
  if (!mode.ok) throw new PrepareReject('unsupported', mode.message, { supported: mode.supported });

  let workspace: 'root' | 'worktree' = 'root';
  let threadId = core.newId();
  let warnings: string[] = [];
  let cleanup = async (): Promise<void> => undefined;

  if (sharedTree) {
    const parent = core.store.getThread(sharedTree.parentId);
    if (raceBase || command.worktree === 'new' || !parent || !projectRoot || projectRoot !== parent.projectId) {
      throw new PrepareReject('conflict', '委派的项目与主对话不一致。');
    }
    const tree = requireSharedTree(core, parent, sharedTree.worktreeId);
    cwd = tree.path;
    workspace = 'worktree';
  } else if (command.worktree === 'new') {
    if (projectRoot === null) throw new PrepareReject('invalid_params', '新建工作树需要一个项目：请给出 projectRoot');
    const config = core.modules.workspace.loadConfig(projectRoot);
    if (!config.ok) throw new PrepareReject('invalid_params', `项目的 marina.json 不合法：${config.errors.join('；')}`);
    const created = core.modules.workspace.createWorktree({
      threadId,
      repoRoot: projectRoot,
      config: config.config,
      raceBase,
      title: command.title ?? issueRef(command.issue)?.key,
      allowHooks: command.allowHooks,
    });
    if (!created.ok) {
      if (created.code === 'hook-needs-approval') {
        throw new PrepareReject('confirmation_required', created.message, {
          confirm: 'allowHooks',
          hookFiles: created.hookFiles ?? [],
        });
      }
      throw new PrepareReject('invalid_params', created.message);
    }
    workspace = 'worktree';
    cwd = created.worktree.path;
    warnings = [...created.warnings];
    const orphan = threadId;
    cleanup = async () => {
      await core.modules.workspace.removeWorktree(orphan).catch(() => undefined);
    };
  }

  return { threadId, cwd, projectRoot, workspace, mode: mode.mode, warnings, cleanup };
}

/** 事务里的裁决。返回的回执由调用方落库；副作用在提交之后由 SessionRunner 执行。 */
export function applyCommand(
  core: Core,
  tx: Tx,
  command: KernelCommand,
  launch: ResolvedCommand | null,
  prepared: PreparedCreate | null,
  sink: Sink,
  handoff?: HandoffPlan,
  approvalActor: string | null = null,
): CommandReceipt {
  const threadOf = (threadId: string): ThreadSummary | null => core.store.getThread(threadId);
  // 已清理的线程仍可阅读。同名目录以后可能属于另一个项目。
  const removed = (thread: ThreadSummary) => thread.workspace === 'worktree' && !core.modules.workspace.getWorktree(thread.id);
  if ((command.type === 'thread.send' || command.type === 'thread.steer' || command.type === 'thread.retry') &&
      pendingRestore(core.store.db, command.threadId)) {
    return refuse(command, { code: 'conflict', message: '上次恢复未能核实，请先选择检查点恢复对应的文件与对话。' });
  }
  if ((command.type === 'thread.send' || command.type === 'thread.steer' || command.type === 'thread.retry' ||
       command.type === 'checkpoint.revert') && pendingCheckpoint(core.store.db, command.threadId)) {
    return refuse(command, { code: 'conflict', message: '上一回合的检查点尚未保存，请先重试保存检查点' });
  }

  switch (command.type) {
    case 'thread.create': {
      if (launch === null || prepared === null) throw new Error('thread.create 缺少准备好的启动信息');
      const capabilities = core.capabilities(command.driverId) ?? { permissionModes: [] };
      const program = command.providerInstanceId ? command.driverId : launch.command[0] ?? '';
      const title = command.title?.trim() || issueRef(command.issue)?.key.slice(0, 200) || defaultTitle(program, prepared.cwd);
      sink.committed.push(
        tx.insertThread({
          id: prepared.threadId,
          ...(command.issue ? { issue: command.issue } : {}),
          title,
          driverId: command.driverId,
          command: launch.command,
          cwd: prepared.cwd,
          env: command.env ?? null,
          mode: prepared.mode,
          workspace: prepared.workspace,
          projectRoot: prepared.projectRoot,
          providerInstanceId: command.providerInstanceId ?? null,
          model: command.model ?? null,
          ...(command.effort ? { effort: command.effort } : {}),
          now: sink.at,
        }),
      );
      // 模式跟着线程落库，之后裁决审批请求、启动会话都按它来。
      // 一档模式都不提供的驱动（终端型）没有可切的档：线程记录里是监督，权限模块那边不必记。
      if (capabilities.permissionModes.length > 0) {
        const settled = core.modules.permissions.setThreadMode(prepared.threadId, prepared.mode, capabilities);
        if (!settled.ok) return refuse(command, { code: 'invalid_params', message: settled.message });
      }
      const warnings = [...prepared.warnings];
      if (launch.warning !== null) warnings.push(command.providerInstanceId ? '实例程序在多个位置可用，请在本机核对程序路径' : launch.warning);
      return { commandId: command.commandId, ok: true, threadId: prepared.threadId, warning: warnings.join('；') || null };
    }

    case 'thread.send':
    case 'thread.steer': {
      const thread = threadOf(command.threadId);
      if (thread === null) return refuse(command, { code: 'not_found', message: '线程不存在' });
      if (manualWait(thread)) return refuse(command, { code: 'conflict', message: '请先结束等待后再发送消息' });
      if (removed(thread)) return refuse(command, { code: 'conflict', message: '线程的工作树已清理，请从保留的分支开始新线程' });
      if (thread.isArchived) return refuse(command, { code: 'conflict', message: '线程已归档' });
      const threadId = thread.id;
      const capabilities = core.capabilities(thread.driverId);
      const terminal = isTerminal(capabilities);
      if (terminal && isLetter(command.commandId)) {
        return refuse(command, { code: 'unsupported', message: '协作消息只保留在邮箱，不会作为终端输入' });
      }
      if (command.type === 'thread.send' && command.startOnly) {
        if (!terminal || thread.driverId !== 'pty') {
          return refuse(command, { code: 'unsupported', message: '只有通用终端支持单独启动' });
        }
        sink.effect(threadId, { type: 'startTerminal' });
        return accept(command);
      }
      const steer = command.type === 'thread.steer' || command.followUp === 'steer';
      const queue = command.type === 'thread.send' && command.followUp === 'queue';
      if (steer && scheduled(thread)) return refuse(command, { code: 'conflict', message: '当前消息尚未送达，请排队到下一轮或取消等待' });
      // 终端里空输入就是按一下回车；结构化的提供方没有“空消息”这回事。
      if (!terminal && command.text.trim().length === 0) {
        return refuse(command, { code: 'invalid_params', message: '消息不能是空的' });
      }
      if (steer && !canSteer(capabilities)) {
        return refuse(command, {
          code: 'unsupported',
          message: '这个提供方不支持引导当前回合；可以排队到下一回合（followUp: "queue"）',
        });
      }
      const model = command.type === 'thread.send' ? command.model : undefined;
      if (model && !capabilities?.supportsTurnModel) return refuse(command, { code: 'unsupported', message: '该驱动不支持在消息中切换模型' });
      const effort = command.type === 'thread.send' ? command.effort : undefined;
      if (effort !== undefined && !capabilities?.supportsTurnEffort) return refuse(command, { code: 'unsupported', message: '此驱动不支持设置推理强度' });
      const issue = effortMismatch(thread.driverId, model ?? thread.model, effort);
      if (issue) return refuse(command, { code: 'unsupported', message: issue });
      const workMode = command.type==='thread.send'?command.workMode:undefined;
      const approvedPlan = command.type==='thread.send'?command.approvedPlan:undefined;
      const rich = command.type === 'thread.send' && (model || effort !== undefined || command.files || command.mentions || workMode || approvedPlan);
      if (rich && terminal) return refuse(command, { code: 'unsupported', message: '不能把文件或线程摘录作为终端命令执行' });
      // 有审批或提问没处理时直接输入文字，等价于带着反馈回答它（FR-PRM-05）。明确排队到下一回合的不受影响。
      if (!queue) {
        const pending = tx.openInboxItems(threadId)[0];
        if (pending !== undefined) {
          if (rich) return refuse(command, { code: 'conflict', message: '请先处理待办，再发送附件或引用' });
          sink.add(threadId, { type: 'user.message', messageId: command.commandId, text: command.text, followUp: 'response' });
          const refusal = resolveRequest(core, tx, pending, { text: command.text }, sink);
          return refusal === null ? accept(command) : refuse(command, refusal);
        }
      }
      if (steer && readWork(core.store.db,threadId)?.plan) {
        return refuse(command, {code:'conflict', message:'请等待计划完成或先停止当前回合。'});
      }
      // 回合进行中的普通消息实际效果是排到下一回合，线程历史里照实记成排队。
      const direct = terminal || (thread.status !== 'running' && !queue && !core.restartPending(threadId));
      const followUp = steer ? 'steer' : direct ? 'send' : 'queue';
      const prepared = command.type === 'thread.send' && !terminal
        ? prepareMessage(core,thread,command,direct,handoff?.mode === 'none')
        : {work:{prompt:command.text,usesGoal:false,commit:undefined},composed:null,images:[]};
      if ('error' in prepared) return refuse(command, prepared.error);
      const {work,composed,images}=prepared;
      work.commit?.();
      let prompt=work.prompt;
      if (handoff) prompt = composePrompt({ ...handoff, message: prompt });
      if (model) tx.setThreadModel(threadId, model);
      if (effort !== undefined || (model && model !== thread.model)) tx.setThreadEffort(threadId, effort ?? undefined);
      sink.add(threadId, { type: 'user.message', messageId: command.commandId, text: command.text, followUp,
        ...(workMode ? { workMode } : {}), ...(approvedPlan ? {approvedPlan} : {}), ...(work.usesGoal ? {usesGoal:true as const} : {}),
        ...(handoff?.mode === 'transfer' ? { transferred: true as const } : {}),
        ...(model ? { model } : {}), ...(effort ? { effort } : {}),
        ...(composed ? { attachments: composed.attachments, mentions: composed.mentions } : {}) });
      if (direct) {
        // 直接送出：终端里按键本来就可以随时输入；空闲线程上这条消息开启下一轮。
        const turn = terminal ? {} : prepareTurn(core, tx, thread, sink);
        sink.effect(threadId, { type: 'send', ...turn, text: prompt, ...(model ? { model } : {}),
          ...(workMode==='plan' ? {plan:true as const}:{}),
          ...(handoff?.mode === 'native' ? { requireResume: true as const } : {}),
          ...(images.length ? { images } : {}), messageId: command.commandId });
        return accept(command);
      }
      // 回合进行中，或明确要求排队：交给追问队列，等该送的时候再送（FR-THR-12）。
      const queued = core.modules.threads.followUp({
        threadId,
        kind: steer ? 'steer' : 'queue',
        text: prompt,
        messageKey: command.commandId,
      });
      if (!queued.ok) return refuse(command, { code: 'invalid_params', message: queued.message });
      if (!queued.duplicate) deliverFollowUps(core, tx, threadId, sink);
      return accept(command);
    }

    case 'thread.respond': {
      const thread = threadOf(command.threadId);
      if (thread === null) return refuse(command, { code: 'not_found', message: '线程不存在' });
      const item = tx.findInboxItemByRequest(thread.id, command.requestId);
      if (item === null) return refuse(command, { code: 'not_found', message: '没有这样一条等待答复的请求' });
      if (item.resolvedAt !== null) return refuse(command, closedRequest(item));
      const refusal = resolveRequest(core, tx, item, command.response, sink, approvalActor);
      return refusal === null ? accept(command) : refuse(command, refusal);
    }

    case 'thread.interrupt':
    case 'thread.resize': {
      const threadId = command.threadId;
      const thread = threadOf(threadId);
      if (thread === null) return refuse(command, { code: 'not_found', message: '线程不存在' });
      if (command.type === 'thread.interrupt' && scheduled(thread)) {
        cancelScheduled(core, tx, threadId, sink);
        return accept(command);
      }
      if (!core.hasSession(threadId)) return refuse(command, { code: 'no_session', message: '线程当前没有运行中的会话' });
      sink.effect(
        threadId,
        command.type === 'thread.interrupt'
          ? { type: 'interrupt' }
          : { type: 'resize', cols: command.cols, rows: command.rows },
      );
      return accept(command);
    }

    case 'thread.goal': {
      const thread=threadOf(command.threadId);
      if (!thread) return refuse(command,{code:'not_found',message:'线程不存在'});
      const error=changeGoal(core,thread,command,sink);
      return error ? refuse(command,error) : accept(command);
    }

    case 'thread.setMode': {
      if (writingPlan(core.store.db,command.threadId) && command.mode!=='supervised') {
        return refuse(command,{code:'conflict',message:'请等计划完成后再提高运行权限。'});
      }
      const thread = threadOf(command.threadId);
      if (thread === null) return refuse(command, { code: 'not_found', message: '线程不存在' });
      if (scheduled(thread)) return refuse(command, { code: 'conflict', message: '消息仍在等待，请先取消排队再更改运行模式' });
      if (thread.isArchived) return refuse(command, { code: 'conflict', message: '线程已归档' });
      const capabilities = core.capabilities(thread.driverId) ?? { permissionModes: [] };
      const changed = core.modules.permissions.setThreadMode(thread.id, command.mode, capabilities);
      if (!changed.ok) return refuse(command, { code: 'unsupported', message: changed.message });
      tx.updateThreadMode(thread.id, command.mode, sink.at);
      sink.add(thread.id, { type: 'thread.mode', mode: command.mode, by: null });
      let warning: string | null = null;
      if (core.hasSession(thread.id)) {
        if (core.sessionSupportsModeSwitch(thread.id)) {
          sink.effect(thread.id, { type: 'setMode', mode: command.mode });
        } else if (thread.status === 'running' || (thread.status === 'waiting' && !manualWait(thread)) || core.hasBackground(thread.id)) {
          // 提供方的模式是启动时定下的，要重启会话才按新模式运行。正在跑的这一轮、或等人答复的请求，
          // 不因为切换模式而被打断：先记下，线程空下来的时候自动重启。Ruddan 这一侧的裁决此刻已经按新模式来。
          core.deferRestart(thread.id);
          warning = core.hasBackground(thread.id)
            ? 'Ruddan 已按新模式处理审批。当前回合和后台任务结束后会自动重启提供方，再交付排队消息。'
            : 'Ruddan 已按新模式处理审批。提供方在这一轮结束后自动重启，再交付排队消息。';
        } else {
          // 空闲着：现在就重启。下一条消息会带着新的模式与续接标识重新启动会话。
          const id = thread.id;
          sink.after.push(() => core.endSession(id, 'restart:mode-change'));
          warning = '已结束原来的提供方进程；下一条消息会按新模式重新启动，并接着这段对话';
        }
      }
      return accept(command, warning);
    }

    case 'thread.archive': {
      const thread = threadOf(command.threadId);
      if (thread === null) return refuse(command, { code: 'not_found', message: '线程不存在' });
      const threadId = thread.id;
      const archive = command.archived ?? true;
      if (thread.isArchived === archive) return accept(command);
      if (thread.workspace !== 'worktree' && command.expectedCleanup) {
        return refuse(command, { code: 'conflict', message: '线程没有可按策略处理的工作树' });
      }
      if (thread.workspace === 'worktree') {
        const retention = core.modules.workspace.retention;
        const action = retention.record(core, command, sink.at);
        if (action === 'conflict') return refuse(command, { code: 'conflict', message: '工作树或清理策略已改变，请重新核对后归档' });
        if (action === 'check') sink.after.push(() => retention.check(core, threadId));
      }
      // 同一事务关闭侧边会话，已单独归档的侧聊不随父对话复原。
      for (const item of core.store.db.raw.prepare(
        'SELECT s.id,s.by_parent,t.archived FROM side_chats s JOIN threads t ON s.id=t.id WHERE s.parent=?'
      ).all(threadId)) {
        if (archive ? !!item.archived : !item.by_parent) continue;
        const id = String(item.id);
        const child = applyCommand(core, tx, { ...command, threadId: id, expectedCleanup: undefined }, null, null, sink);
        if (!child.ok) throw new Error(child.error.message);
        core.store.db.raw.prepare('UPDATE side_chats SET by_parent=? WHERE id=?').run(Number(archive), id);
      }
      if (archive) {
        if (manualWait(thread)) restoreAfterWait(core.store.db, sink, threadId, 'cancelled');
        closeTools(core.store.db, threadId, sink, 'archived');
        closeBackground(core.store.db, threadId, sink, 'all');
      }
      tx.setArchived(threadId, archive, sink.at);
      sink.add(threadId, { type: archive ? 'thread.archived' : 'thread.unarchived' });
      if (!archive) return accept(command);
      closeOpenRequests(tx, threadId, 'archived', sink);
      core.modules.permissions.cancelOpen(threadId, 'archived');
      core.modules.inbox.resolveThread(threadId, 'archived');
      if (scheduled(thread)) cancelScheduled(core, tx, threadId, sink);
      cancelFollowUps(core, threadId, sink, '线程已归档，这条消息没有送出');
      if (core.hasSession(threadId)) sink.effect(threadId, { type: 'kill' });
      return accept(command);
    }

    case 'thread.wait': {
      const thread = threadOf(command.threadId);
      if (!thread) return refuse(command, { code: 'not_found', message: '线程不存在' });
      const issue = core.waits.change(thread, command, sink);
      return issue ? refuse(command, { code: 'conflict', message: issue }) : accept(command);
    }

    case 'thread.pin': {
      const thread = threadOf(command.threadId);
      if (thread === null) return refuse(command, { code: 'not_found', message: '线程不存在' });
      core.modules.threads.setPinned(thread.id, command.pinned);
      sink.add(thread.id, { type: 'thread.pinned', pinned: command.pinned });
      return accept(command);
    }

    case 'thread.retry': {
      const thread = threadOf(command.threadId);
      if (thread === null) return refuse(command, { code: 'not_found', message: '线程不存在' });
      if (manualWait(thread)) return refuse(command, { code: 'conflict', message: '请先结束等待后再发送消息' });
      if (command.expectedLastSeq !== undefined && command.expectedLastSeq !== thread.lastSeq) {
        return refuse(command, { code: 'conflict', message: '线程已有新消息或已在其他设备重试，请先查看最新记录' });
      }
      if (scheduled(thread)) return refuse(command, { code: 'conflict', message: '消息已经在等待，无须再次提交' });
      if (removed(thread)) return refuse(command, { code: 'conflict', message: '线程的工作树已清理，请从保留的分支开始新线程' });
      if (thread.isArchived) return refuse(command, { code: 'conflict', message: '线程已归档' });
      // 以线程历史为准：空闲时直接送出的消息也要能重试，它不经过追问队列。
      const last = tx.lastUserMessage(thread.id);
      if (last === null) return refuse(command, { code: 'not_found', message: '这个线程还没有送出过消息，没有可重试的' });
      if (last.hasContext) return refuse(command, { code: 'conflict', message: '请重新核对工作方式、转移的对话、附件和引用后再发送，以免丢失上下文' });
      const retried = core.modules.threads.followUp({
        threadId: thread.id,
        kind: last.followUp === 'steer' ? 'steer' : 'queue',
        text: last.text,
        messageKey: command.commandId,
      });
      if (!retried.ok) return refuse(command, { code: 'invalid_params', message: retried.message });
      if (!retried.duplicate) {
        sink.add(thread.id, {
          type: 'user.message',
          messageId: retried.message.messageKey,
          text: retried.message.text,
          followUp: retried.message.kind,
        });
        deliverFollowUps(core, tx, thread.id, sink);
      }
      return accept(command);
    }

    case 'thread.followUp.cancel': {
      const thread = threadOf(command.threadId);
      if (thread === null) return refuse(command, { code: 'not_found', message: '线程不存在' });
      cancelFollowUps(core, thread.id, sink, '已取消排队，这条消息没有送出');
      return accept(command);
    }

    case 'inbox.respond': {
      const item = core.store.getInboxItem(command.itemId);
      if (item === null) return refuse(command, { code: 'not_found', message: '待办不存在' });
      if (item.resolvedAt !== null) return refuse(command, closedRequest(item));
      const refusal = resolveRequest(core, tx, item, command.response, sink, approvalActor);
      return refusal === null ? accept(command) : refuse(command, refusal);
    }

    case 'inbox.snooze': {
      const snoozed = core.modules.inbox.snooze(command.itemId, command.until);
      if (snoozed.ok) return accept(command);
      return refuse(command, { code: snoozed.code === 'not-found' ? 'not_found' : 'invalid_params', message: snoozed.message });
    }

    case 'inbox.unsnooze': {
      if (!core.modules.inbox.unsnooze(command.itemId)) return refuse(command, { code: 'not_found', message: '这条待办没有被稍后处理' });
      return accept(command);
    }

    case 'inbox.dismiss': {
      const dismissed = core.modules.inbox.dismiss(command.itemId);
      if (dismissed.ok) return accept(command);
      return refuse(command, { code: dismissed.code === 'not-found' ? 'not_found' : 'conflict', message: dismissed.message });
    }

    case 'checkpoint.retry': {
      const thread = threadOf(command.threadId);
      if (!thread) return refuse(command, { code: 'not_found', message: '线程不存在' });
      const pending = pendingCheckpoint(core.store.db, thread.id);
      if (thread.isArchived || removed(thread) || !pending || pending.turnId !== command.turnId ||
          String(Math.max(1, tx.currentTurn(thread.id))) !== pending.turnId) {
        return refuse(command, { code: 'conflict', message: '待保存的回合已改变或不可用，请刷新线程' });
      }
      const error = saveTurnCheckpoint(core, thread, sink, pending.turnId, pending.reason, true);
      if (error) return refuse(command, { code: 'conflict', message: error });
      deliverFollowUps(core, tx, thread.id, sink);
      return accept(command);
    }
    case 'checkpoint.revert':
      // 只有编排器的异步恢复流程可在验证对话后切换工作树。
      return refuse(command, { code: 'unsupported', message: '需要先核对会话与检查点' });
  }
  return refuse(command, { code: 'unsupported', message: '该命令尚未接入当前内核' });
}

/** 等实例名额时不创建空回合，也不把别人等待期间写入的文件计入这一轮。 */
function prepareTurn(core: Core, tx: Tx, thread: ThreadSummary, sink: Sink) {
  if (thread.provider.instanceId) {
    sink.setState(thread.id, 'running', 'provider:preparing');
    return { scheduled: true as const };
  }
  return { startedSeq: startTurn(core, tx, thread.id, thread.cwd, sink) };
}

function cancelScheduled(core: Core, tx: Tx, id: string, sink: Sink): void {
  const detail = '已取消等待，消息没有发送给提供方';
  // 更早的指令可能还在等传输回执。只撤销尚未创建回合的最后一次发送。
  const row = core.store.listPendingEffects().reverse().find(item =>
    item.threadId === id && item.effect.type === 'send' && item.effect.scheduled);
  if (row?.effect.type === 'send') {
    for (const event of deliveryEvents(row.effect, { state: 'failed', detail })) sink.add(id, event);
    tx.updateEffect(row.id, 'voided', detail);
  }
  cancelFollowUps(core, id, sink, detail);
  sink.setState(id, 'idle', 'provider:cancelled');
  sink.after.push(() => core.cancelPreparation?.(id));
}

/** 在记录回合的同一事务中排除重复启动。启动阶段仍只来自驱动。 */
export function startTurn(core: Core, tx: Tx, threadId: string, cwd: string, sink: Sink): number {
  const turn = tx.nextTurn(threadId);
  beginReviewTurn(core.store.db, threadId, turn, cwd);
  const start = sink.add(threadId, { type: 'turn.started', turnId: String(turn) });
  sink.setState(threadId, 'running', 'turn:submitted');
  return start.seq;
}

/**
 * 处理一条请求类待办：答复原样交还给提出请求的智能体。
 * 审批先经过权限模块的裁决与留痕（FR-SEC-15）；它不认可就不落库、不送出。
 */
function resolveRequest(
  core: Core,
  tx: Tx,
  item: InboxItem,
  response: InboxResponse,
  sink: Sink,
  actor: string | null = null,
): Refusal | null {
  const threadId = item.threadId;
  if ('optionId' in response && !(item.options ?? []).some((option) => option.id === response.optionId)) {
    return { code: 'invalid_params', message: '答复不在提供方给出的选项中' };
  }
  if (item.kind === 'approval') {
    const decided = core.modules.permissions.respond({ threadId, requestId: item.requestId, answer: response, actor });
    // not-found：这条请求不是经权限模块登记的（例如更早的记录），按内核自己的记录处理。
    if (!decided.ok && decided.code !== 'not-found') {
      const code = decided.code === 'already-answered' ? 'conflict' : decided.code === 'unknown-option' ? 'invalid_params' : 'conflict';
      return { code, message: decided.message };
    }
  }
  if (item.kind === 'approval' && 'optionId' in response &&
    // 原生 ExitPlanMode 刻意不声明供自动裁决用的 optionOutcomes。只接受先前记录的同一审批。
    (response.optionId === 'allow' || item.options?.some(option => option.id === response.optionId && option.behavior === 'allow'))) {
    acceptPlanExit(core.store.db, threadId, item.requestId);
  }
  tx.resolveInboxItem(item.id, 'optionId' in response ? `option:${response.optionId}` : 'text', sink.at);
  sink.add(threadId, { type: 'inbox.resolved', itemId: item.id, requestId: item.requestId, resolution: response, by: actor });
  sink.effect(threadId, { type: 'respond', requestId: item.requestId, response });
  if (tx.openInboxItems(threadId).length === 0) sink.setState(threadId, 'running', 'request-answered');
  return null;
}

/**
 * 把此刻该送出的追问送出去。每次线程状态变化之后调一次：回合结束、请求答复完且没有未决的了、会话退出（FR-THR-12）。
 * 能不能插话、送出后是开新一轮还是当作带反馈的答复，都由追问队列按线程此刻的情形决定。
 */
export function deliverFollowUps(core: Core, tx: Tx, threadId: string, sink: Sink): void {
  const thread = core.store.getThread(threadId);
  if (thread === null || thread.isArchived) return;
  // 不让排队消息落到权限模式尚未更新的旧会话。回合内的引导和待办答复仍然可用。
  if (thread.status !== 'running' && thread.status !== 'waiting' && core.restartPending(threadId)) return;
  const capabilities = core.capabilities(thread.driverId);
  const terminal = isTerminal(capabilities);
  const situation = { busy: !terminal && thread.status === 'running', waiting: thread.status === 'waiting' };
  for (const delivery of core.modules.threads.deliver(threadId, situation, { steerWhileRunning: canSteer(capabilities) })) {
    if (delivery.as === 'feedback') {
      const pending = tx.openInboxItems(threadId)[0];
      if (pending !== undefined) resolveRequest(core, tx, pending, { text: delivery.text }, sink);
      continue;
    }
    if (terminal && isLetter(delivery.messageKey)) {
      // 接收状态可能在排队期间改变。终端型智能体只查邮箱，不能代用户输入。
      for (const messageId of [delivery.messageKey, ...(delivery.otherLetterIds ?? [])]) {
        sink.add(threadId, { type: 'message.delivery', messageId, state: 'failed', detail: '只保留在协作邮箱' });
      }
      continue;
    }
    // 空闲线程上送出的消息开启新一轮；回合进行中的引导是插进当前这一轮，不另算一轮。
    const turn = !terminal && !situation.busy ? prepareTurn(core, tx, thread, sink) : {};
    sink.effect(threadId, { type: 'send', ...turn, text: delivery.text, messageId: delivery.messageKey,
      ...(delivery.otherLetterIds ? { otherLetterIds: delivery.otherLetterIds } : {}) });
  }
}

export { cancelFollowUps };
