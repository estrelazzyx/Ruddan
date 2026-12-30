/** FR-ORG-01..03、10、11。服务端持有线程关系、尝试、熔断和用户可核查的停止证据。 */
import {
  RpcError, type DelegateTaskInput, type DelegationControl, type DelegationListing,
  type DelegationTask, type EventEnvelope, type DelegateBlock, type ThreadSummary,
} from '@marina/contracts';
import { planDelegation } from '@marina/delegation-core/delegation';
import { TaskError, TaskLedger, type Actor } from '@marina/delegation-core/task';
import { agentSpec, requireLiveThread, threadBlock } from '../managed.ts';
import type { Orchestrator } from '../orchestrator/index.ts';
import { cancelFollowUps } from '../orchestrator/commands.ts';
import type { KernelCommand } from '../validate.ts';
import { requireSharedTree } from '../workspace/members.ts';
import { inspectInstallation } from '../workspace/installation.ts';
import { awaitingInstall, holding, latest, ledgerFor, TaskJournal, view, type RecordTask } from './journal.ts';
import { observeTask, recoverTask } from './observe.ts';
import { deliver, receipt, recoverMail } from './mail.ts';
import { LinkedTasks, linkedTaskId } from './links.ts';
import { linkPrefix } from './link-params.ts';

const active = ['starting','running','waiting'];
const MAX_DEPTH = 8;
const MAX_ACTIVE = 24;

// 重试前与真正发送前核对原始委派，避免子对话已被另行修改。
function taskChild(core: Orchestrator, id: string, input: DelegateTaskInput) {
  const child = requireLiveThread(core, id);
  if (child.mode !== 'supervised' || child.driverId !== input.driverId || child.provider.instanceId !== (input.providerInstanceId ?? null)) {
    throw new RpcError('conflict', '子对话的智能体或权限已改变。');
  }
  if (child.model !== (input.model ?? null) || child.effort !== input.effort) {
    throw new RpcError('conflict', '子对话的模型或推理强度已改变。请核对后新建委派。');
  }
  return child;
}

function needsApproval(core: Orchestrator, child: ThreadSummary) {
  if (child.workspace !== 'worktree' || core.modules.workspace.isReady(child.id)) return false;
  const install = inspectInstallation(core, child.id);
  if (install.state === 'unavailable') throw new RpcError('conflict', '请先核对项目配置和工作树。');
  return install.state === 'pending-approval';
}

export class Delegations {
  readonly journal: TaskJournal;
  readonly links: LinkedTasks;
  private readonly core: Orchestrator;
  private readonly stopTimers = new Map<string, NodeJS.Timeout>();
  private readonly starting = new Set<Promise<unknown>>();
  private readonly unsubscribe;
  private readonly dirty = new Set<string>();
  private closed = false;

  constructor(core: Orchestrator) {
    this.core = core;
    this.journal = new TaskJournal(core);
    this.links = new LinkedTasks(this.journal);
    this.unsubscribe = core.subscribe(event => this.record(event));
  }

  recover() {
    // 服务启动不重发消息、不重启智能体。先消费已落库的事实，再把证据不足的尝试留给人核实。
    const db = this.journal.db;
    recoverMail(this.journal);
    for (const entry of db.prepare('SELECT * FROM delegation_holds ORDER BY rowid DESC').all()) {
      this.core.noteBackground(String(entry.parent), String(entry.seq), true);
      if (!String(entry.task).startsWith(linkPrefix)) recoverTask(this.journal, String(entry.task));
    }
  }

  private record(event: EventEnvelope) {
    const { threadId, payload } = event;
    if (this.closed || payload.type === 'notice' || payload.type === 'text.delta' || payload.type === 'user.message') return;
    if (payload.type === 'message.delivery' && payload.messageId.startsWith('rd-mail-')) {
      receipt(this.journal, threadId, payload.messageId, payload.state);
    }
    if (!(payload.type === 'error' && payload.responseUnconfirmed) &&
        !['session.started','thread.state','turn.end','session.exited','message.delivery','permission.request','question','inbox.resolved'].includes(payload.type)) return;
    if (this.dirty.has(threadId)) return;
    this.dirty.add(threadId);
    // 在当前提交的一批事实全部可见之后处理，避免 session.exited 盖过同批次的 spawn-failed。
    queueMicrotask(() => {
      if (!this.dirty.delete(threadId) || this.closed) return;
      try { this.sync(threadId); }
      catch { console.error('[ruddan] 子任务状态同步失败，将在下次查询时重试'); }
    });
  }

  private sync(threadId: string) {
    const row = this.journal.byChild(threadId);
    if (row && holding(row.task)) {
      observeTask(this.journal, row);
      if (!holding(row.task)) this.clearTimer(row.task.id);
    }
  }

  private clearTimer(id: string) {
    clearTimeout(this.stopTimers.get(id));
    this.stopTimers.delete(id);
  }

  async close() {
    this.closed = true;
    this.unsubscribe();
    for (const timer of this.stopTimers.values()) clearTimeout(timer);
    this.stopTimers.clear();
    await Promise.allSettled([...this.starting]);
  }

  uncertain(thread: string) {
    return !!this.journal.db.prepare("SELECT 1 FROM delegated_tasks WHERE child=? AND json_extract(data,'$.task.state') IN ('unknown','stopping')")
      .get(thread);
  }

  check(command: KernelCommand): { code: 'permission_denied' | 'conflict'; message: string } | null {
    if (!('threadId' in command)) return null;
    const id = command.threadId;
    if (command.type === 'thread.archive' && command.archived !== false && this.journal.db.prepare(
      'SELECT 1 FROM delegation_holds h LEFT JOIN delegated_tasks t ON t.id=h.task WHERE h.parent=? OR t.child=? LIMIT 1'
    ).get(id, id)) return { code: 'conflict', message: '请先停止或核实相关子任务，再归档对话。' };
    const owner = this.journal.db.prepare('SELECT source,owner FROM managed_agents WHERE thread=?').get(id);
    if (!owner) return null;
    if (command.type === 'thread.setMode' && command.mode !== 'supervised') {
      return { code: 'permission_denied', message: '委派、机器人和触发器任务仅允许监督模式。' };
    }
    if (owner.source === 'trigger' && command.type === 'thread.switchProvider') {
      return { code: 'permission_denied', message: '请在定时任务或 Webhook 的设置中更换智能体。' };
    }
    if (owner.source === 'im' && command.type === 'thread.switchProvider') {
      return { code: 'permission_denied', message: '机器人任务不能更换绑定的智能体。' };
    }
    if (owner.source === 'delegation' &&
        ['thread.send','thread.retry','thread.steer','thread.switchProvider','checkpoint.revert'].includes(command.type)) {
      const row = this.journal.byId(String(owner.owner));
      if (awaitingInstall(row.task)) {
        return { code: 'conflict', message: '请先在本机核准安装，再从主对话继续任务。' };
      }
      if (row.child !== id || !['running','waiting','completed'].includes(row.task.state) &&
          !(row.task.state === 'starting' && command.commandId === 'rd-task-send-' + latest(row).id)) {
        return { code: 'conflict', message: '请先在父对话中核实或重试这次委派。' };
      }
      if (holding(row.task) && (command.type === 'thread.switchProvider' || command.type === 'checkpoint.revert')) {
        return { code: 'conflict', message: '请先结束这次委派。' };
      }
    }
    return null;
  }

  private listTask(row: RecordTask, canCreate: boolean) {
    const item = view(row);
    if (!canCreate || !item.waitingForInstall || !row.child) return item;
    // 配对控制端仅能看到能否继续。命令内容和批准操作留在本机。
    try {
      const info = inspectInstallation(this.core, row.child);
      if (info.state === 'not-needed' || info.state === 'done' ||
          (info.approved && (info.state === 'pending' || info.state === 'failed'))) {
        item.installReady = true;
        item.reason = null;
      }
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
    }
    return item;
  }

  list(id: string, canCreate = false): DelegationListing {
    if (!this.core.store.getThread(id)) throw new RpcError('not_found', '未找到对话。');
    for (const row of this.journal.children(id)) if (row.child && holding(row.task)) this.sync(row.child);
    this.sync(id);
    const parent = this.journal.byChild(id);
    return {
      parent: parent ? view(parent) : null, tasks: this.journal.children(id).map(row => this.listTask(row, canCreate)), messages: this.journal.mail(id),
      ...(canCreate && this.links.eligible(id) ? { links: this.links.list(id) } : {}),
      ...(canCreate ? {createBlocked: this.blocked(this.core.store.getThread(id)!)} : {}),
    };
  }

  private blocked(parent: ThreadSummary): DelegateBlock | null {
    const status = threadBlock(this.core, parent);
    if (status) return status;
    const source = this.journal.db.prepare('SELECT source FROM managed_agents WHERE thread=?').get(parent.id)?.source;
    if (source === 'im' || source === 'trigger') return source;
    let upstream = this.journal.byChild(parent.id);
    for (let depth = 1; upstream; depth++) {
      if (depth >= MAX_DEPTH) return 'depth';
      if (awaitingInstall(upstream.task) || !['running','waiting','completed'].includes(upstream.task.state)) return 'ancestor';
      upstream = this.journal.byChild(upstream.input.threadId);
    }
    return this.hasRoom(1) ? null : 'capacity';
  }

  private validateParent(id: string, reserved = false) {
    const parent = this.core.store.getThread(id);
    if (!parent) throw new RpcError('not_found', '未找到对话。');
    const block = this.blocked(parent);
    if (!block || (reserved && block === 'capacity')) return parent;
    const reasons: Record<DelegateBlock,string> = {
      archived:'对话已归档。', workspace:'工作树已清理。',
      trigger:'定时或 Webhook 任务不能再委派。',
      im:'外部机器人任务不得再委派到其他账号。', depth:'委派层数已达上限。',
      ancestor:'上级任务尚未启动或已结束。', capacity:'当前的委派任务已达上限，请等已有任务结束。',
    };
    throw new RpcError(block === 'im' || block === 'trigger' ? 'permission_denied' : 'conflict', reasons[block]);
  }

  link(input: import('@marina/contracts').LinkRequest) {
    return this.links.update(input, () => this.validateParent(input.threadId));
  }

  async create(input: DelegateTaskInput): Promise<DelegationTask> {
    const replay = this.journal.replay(input.commandId, input);
    if (replay) return view(this.journal.byId(replay));
    return this.start(this.prepareTask(input), input);
  }

  private prepareTask(input: DelegateTaskInput): RecordTask {
    const parent = this.validateParent(input.threadId);
    if (input.linked) this.links.assertProject(parent.id, input.linked.projectId);
    if (input.worktree === 'parent' && input.linked) throw new RpcError('invalid_params', '跨环境请明确选择目标项目根或新工作树。');
    const sharedTreeId = input.worktree === 'parent' && parent.workspace === 'worktree'
      ? requireSharedTree(this.core, parent).id : undefined;
    agentSpec(this.core, input);
    if (input.worktree === 'new' && !parent.projectId) throw new RpcError('invalid_params', '独立工作树需要父对话关联 Git 项目。');
    const plan = planDelegation({
      parentThreadId: input.threadId, parentTaskId: this.journal.byChild(input.threadId)?.task.id ?? null,
      prompt: input.prompt, title: input.title || input.prompt.slice(0, 60),
      target: input.model ? { kind: 'model', driverId: input.driverId, model: input.model } : { kind: 'agent', driverId: input.driverId },
      placement: input.worktree === 'new' ? 'newWorktree' : 'sameWorktree',
    }, { parentMode: parent.mode });
    const ledger = new TaskLedger({ now: () => this.core.now() });
    const id = input.linked ? linkedTaskId(input.commandId.slice(linkPrefix.length), input.linked.environmentId, input.threadId) : plan.taskId;
    if (input.linked && this.journal.db.prepare('SELECT 1 FROM delegated_tasks WHERE id=?').get(id)) {
      throw new RpcError('conflict', '委派编号已使用，请重新核对。');
    }
    const task = ledger.create({ id, title: plan.title, parentTaskId: plan.parentTaskId });
    return {
      task, input, sharedTreeId, child: null, result: null, created: this.core.now(), updated: this.core.now(), cursor: 0, first: 0, workers: [],
    };
  }

  hasRoom(count: number): boolean {
    const active = this.journal.db.prepare('SELECT count(*) AS n FROM delegation_holds').get();
    return Number(active?.n) + count <= MAX_ACTIVE;
  }

  // 全部候选先核对，再一次性保存竞速、任务和占位。恢复时不根据空白进度重新派发。
  startRace(inputs: DelegateTaskInput[], race: NonNullable<RecordTask['race']>, reserve: (ids: string[]) => void) {
    if (!this.hasRoom(inputs.length)) throw new RpcError('conflict', '当前委派名额不足以启动全部候选。');
    const rows = inputs.map(input => ({ ...this.prepareTask(input), race }));
    this.core.jobUpdate(sink => {
      reserve(rows.map(row => row.task.id));
      for (const row of rows) this.reserveStart(row, row.input, sink);
    });
    for (const row of rows) void this.launchTracked(row);
  }

  private start(row: RecordTask, action: DelegateTaskInput | DelegationControl): Promise<DelegationTask> {
    this.core.jobUpdate(sink => this.reserveStart(row, action, sink));
    return this.launchTracked(row);
  }

  private reserveStart(row: RecordTask, action: DelegateTaskInput | DelegationControl, sink: import('../orchestrator/core.ts').Sink) {
    const ledger = ledgerFor(row, this.core.now());
    if (awaitingInstall(row.task)) ledger.resumeStart(row.task.id);
    else ledger.requestStart(row.task.id);
    row.result = null;
    delete row.saving;
    this.journal.remember(action.commandId, action, row.task.id);
    this.journal.transition(row, ledger, sink);
  }

  private launchTracked(row: RecordTask) {
    const job = this.launch(row.task.id, latest(row).id);
    this.starting.add(job);
    const clear = () => this.starting.delete(job);
    void job.then(clear, clear);
    return job;
  }

  private async launch(id: string, attempt: string) {
    const { core, journal } = this;
    const fresh = () => {
      const current = journal.byId(id);
      if (this.closed || latest(current).id !== attempt || current.task.state !== 'starting') {
        throw new RpcError('conflict', '任务已取消。');
      }
      return current;
    };
    try {
      const row = fresh();
      const input = row.input;
      const parent = requireLiveThread(core, input.threadId);
      if (input.linked) this.links.assertProject(input.threadId, input.linked.projectId);
      if (row.sharedTreeId) requireSharedTree(core, parent, row.sharedTreeId);
      const agent = agentSpec(core, input);
      if (!row.child) {
        const created = await core.execute({
          type: 'thread.create', commandId: 'rd-task-create-' + attempt,
          title: row.task.title, ...agent,
          ...(parent.projectId ? { projectRoot: parent.projectId } : { cwd: parent.cwd }),
          worktree: input.worktree === 'new' ? 'new' : 'root',
        }, { raceBase: row.race, sharedTree: row.sharedTreeId ? { parentId: parent.id, worktreeId: row.sharedTreeId } : undefined,
          bindNewThread: (child, sink) => {
          const record = fresh();
          requireLiveThread(core, input.threadId);
          if (input.linked) this.links.assertProject(input.threadId, input.linked.projectId);
          if (record.race && core.modules.workspace.getWorktree(child)?.baseCommit !== record.race.commit) {
            throw new RpcError('conflict', '候选工作树的基点已改变。');
          }
          record.child = child;
          record.workers.push(child);
          record.first = record.cursor = 0;
          journal.write(record);
          journal.db.prepare("INSERT INTO managed_agents VALUES(?,'delegation',?)").run(child, id);
          sink.add(child, { type: 'notice', message: '[Ruddan] 来自父对话的委派，使用监督模式。' });
          sink.add(parent.id, { type: 'notice', message: '[Ruddan] 已创建子对话 · ' + row.task.title,
            taskProgress: { taskId:id, attemptId:attempt, state:record.task.state, attempt:latest(record).n } });
        } });
        if (!created.ok) throw new RpcError(created.error.code, created.error.message);
      }
      const next = fresh();
      const child = taskChild(core, next.child!, input);
      if (next.sharedTreeId && (child.cwd !== parent.cwd || child.projectId !== parent.projectId ||
          core.modules.workspace.getWorktree(child.id)?.id !== next.sharedTreeId)) {
        throw new RpcError('conflict', '子对话已不在原工作树中。');
      }
      if (needsApproval(core, child)) {
        const ledger = ledgerFor(next, core.now());
        ledger.deferStart(id, '请在本机核准项目安装命令，再继续任务。');
        core.jobUpdate(sink => journal.transition(next, ledger, sink));
        return view(next);
      }
      if (next.race) {
        const work = core.modules.workspace.getWorktree(child.id);
        if (!work || work.baseCommit !== next.race.commit || work.projectRoot !== parent.projectId) {
          throw new RpcError('conflict', '竞速工作树与发起时的版本不一致。');
        }
        const count = journal.db.prepare('SELECT turn_count FROM threads WHERE id=?').get(child.id);
        next.race.turn = Number(count?.turn_count) + 1;
      }
      next.first = next.cursor = child.lastSeq;
      journal.write(next);
      const sent = await core.execute({
        type: 'thread.send', threadId: child.id, text: input.prompt, commandId: 'rd-task-send-' + attempt,
      });
      if (!sent.ok) throw new RpcError(sent.error.code, sent.error.message);
      this.sync(child.id);
    } catch (error) {
      const record = journal.byId(id);
      if (latest(record).id === attempt && record.task.state === 'starting') {
        const ledger = ledgerFor(record, core.now());
        if (record.child && (core.hasSession(record.child) || core.store.getReceipt('rd-task-send-' + attempt))) {
          ledger.markUnknown(id, attempt, '暂时无法核实派发结果，请检查子对话。');
        } else ledger.markStartFailed(id, attempt, error instanceof RpcError ? error.message : '无法启动智能体，请检查程序或工作目录。');
        core.jobUpdate(sink => journal.transition(record, ledger, sink));
      }
    }
    return view(journal.byId(id));
  }

  private checkRetry(child: string) {
    // 中间任务失败时会先释放自己的占位，更深一层可能仍在执行、等审批或等待人工核实。
    // 只检查这次尝试自己的子树，不阻塞同一父对话的其他委派。
    const busy=this.journal.db.prepare(`WITH RECURSIVE family(id) AS (
      SELECT ? UNION SELECT t.child FROM delegated_tasks t JOIN family f ON t.parent=f.id WHERE t.child IS NOT NULL
    ) SELECT 1 FROM family f WHERE EXISTS (SELECT 1 FROM delegation_holds WHERE parent=f.id)
      OR EXISTS (SELECT 1 FROM provider_tasks WHERE thread_id=f.id) LIMIT 1`).get(child);
    if (busy) throw new RpcError('conflict', '上次尝试仍有未结束或待核实的子任务，请先在子对话里处理，再重试。');
  }

  async control(input: DelegationControl, actor: Actor): Promise<DelegationTask> {
    const { commandId, threadId, taskId, action, attemptId } = input;
    const replay = this.journal.replay(commandId, input);
    if (replay) return view(this.journal.byId(replay));
    let row = this.journal.byId(taskId);
    if (row.input.threadId !== threadId) throw new RpcError('permission_denied', '请从父对话操作此任务。');
    if (row.child) this.sync(row.child);
    row = this.journal.byId(taskId);
    if (latest(row).id !== attemptId) throw new RpcError('conflict', '任务已开始另一次尝试，请刷新后核对。');
    const ledger = ledgerFor(row, this.core.now());
    try {
      if (action === 'retry') {
        const deferred = awaitingInstall(row.task);
        this.validateParent(threadId, deferred);
        if (row.race && this.journal.db.prepare('SELECT 1 FROM race_runs WHERE id=? AND published IS NOT NULL').get(row.race.id)) {
          throw new RpcError('conflict', '这场竞速已有发布记录，不能重新启动。');
        }
        if (deferred || row.task.state === 'failed' || row.task.state === 'pending') {
          if (!deferred && row.child) this.checkRetry(row.child);
          agentSpec(this.core, row.input);
          if (row.input.linked) this.links.assertProject(threadId, row.input.linked.projectId);
          if (row.child && needsApproval(this.core, taskChild(this.core, row.child, row.input))) {
            throw new RpcError('conflict', '请先在本机核准项目安装命令。');
          }
        }
        return await this.start(row, input);
      }
      if (action === 'stop') {
        if (row.saving && row.task.state === 'waiting') throw new RpcError('conflict', '本轮已经结束，请在子对话补存检查点。');
        if (!active.includes(row.task.state)) throw new RpcError('conflict', '请先核对本次任务的状态。');
        if (row.child) this.stopChildren(row.child);
        this.stop(row, input);
        return view(this.journal.byId(taskId));
      }
      if (action === 'reset') ledger.resetBreaker(taskId, actor);
      else if (action === 'confirmStopped') {
        if (input.exitCode === undefined || (row.child && this.core.sessionInUse(row.child))) {
          throw new RpcError('conflict', '请先核实智能体已退出并填写退出码。');
        }
        ledger.resolveUnknown(taskId, actor, { kind: 'stopped', attemptId, exit: { kind: 'exited', code: input.exitCode } });
      } else {
        if (!row.child) throw new RpcError('conflict', '尚未建立子对话。');
        ledger.resolveUnknown(taskId, actor, { kind: 'running', attemptId });
      }
      this.core.jobUpdate(sink => {
        this.journal.remember(commandId, input, taskId);
        this.journal.transition(row, ledger, sink);
      });
      return view(row);
    } catch (error) {
      if (error instanceof TaskError) throw new RpcError('conflict', error.message);
      throw error;
    }
  }

  interrupt(id: string) {
    const children = this.stopChildren(id);
    this.sync(id);
    const self = this.journal.byChild(id);
    if (!self || !active.includes(self.task.state)) return children;
    this.stop(self);
    return true;
  }

  private stopChildren(id: string) {
    let changed = this.links.stop(id).length > 0;
    for (const row of this.journal.children(id)) {
      if (row.child && this.stopChildren(row.child)) changed = true;
      if (!active.includes(row.task.state)) continue;
      // 结束事件可能和级联停止在同一轮到达。先处理已提交的事实。
      if (row.child) this.sync(row.child);
      const current = this.journal.byId(row.task.id);
      if (!active.includes(current.task.state)) continue;
      this.stop(current);
      changed = true;
    }
    return changed;
  }

  private stop(row: RecordTask, input?: DelegationControl) {
    const { core, journal } = this;
    const id = row.task.id, child = row.child, attempt = latest(row).id;
    if (!active.includes(row.task.state)) throw new RpcError('conflict', '此任务已结束或正在核实停止情况。');
    const ledger = ledgerFor(row, core.now());
    if (child && row.saving && row.task.state === 'waiting') {
      // 本轮已经结束，保留补存和回填资格。撤回尚未投递的追问，避免补存后再启动一轮。
      core.jobUpdate(sink => cancelFollowUps(core, child, sink, '已请求停止，取消后续消息'));
      return;
    }
    const live = child && core.hasSession(child);
    // 仅由宿主确认从未派发、且同一事务撤销待发指令时，才可以直接取消。
    const deferred = awaitingInstall(row.task);
    const unsent = !live && (deferred || row.task.state === 'starting') && (!child || !core.store.getReceipt('rd-task-send-' + attempt)
      || core.store.listPendingEffects().some(e => e.threadId === child && e.effect.type === 'send' &&
        e.effect.messageId === 'rd-task-send-' + attempt && !core.hasSession(child)));
    if (unsent) {
      if (deferred) ledger.resumeStart(id);
      ledger.cancelUnlaunched(id, attempt);
    } else if (!live) ledger.markUnknown(id, attempt, '未拿到退出证据，请核实进程状态。');
    else ledger.requestStop(id);
    core.jobUpdate(sink => {
      if (input) journal.remember(input.commandId, input, id);
      if (child) {
        cancelFollowUps(core, child, sink, '子任务已请求停止');
        if (unsent && !deferred) {
          for (const effect of core.store.listPendingEffects()) {
            if (effect.threadId === child) sink.inTransaction.updateEffect(effect.id, 'voided', '启动前已取消');
          }
          sink.add(child, { type: 'message.delivery', messageId: 'rd-task-send-' + attempt, state: 'failed', detail: '启动前已取消' });
          sink.setState(child, 'idle', 'provider:cancelled');
          sink.after.push(() => core.cancelPreparation(child));
        }
      }
      journal.transition(row, ledger, sink);
    });
    if (live && child) {
      const unknown = () => {
        this.clearTimer(id);
        if (this.closed) return;
        const state = journal.byId(id);
        if (state.task.state !== 'stopping' || latest(state).id !== attempt) return;
        const update = ledgerFor(state, core.now());
        update.markUnknown(id, attempt, '未收到进程退出信号，请核实后处理。');
        core.jobUpdate(sink => journal.transition(state, update, sink));
      };
      this.stopTimers.set(id, setTimeout(unknown, 10_000).unref());
      try { core.endSession(child, 'delegation:stop'); } catch { unknown(); }
    }
  }

  message(input: Parameters<typeof deliver>[1]) {
    return deliver(this.journal, input);
  }
}
