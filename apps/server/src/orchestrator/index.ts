/**
 * 编排器：把命令裁决成事件（DP-6）。
 *
 * 编排器自己不做 I/O——事件、投影、命令回执、待执行的副作用在同一个事务里提交，
 * 副作用由 SessionRunner 在提交后执行。裁决、提供方事件、恢复、摘要按领域拆在旁边几个文件里。
 * 这个类只负责对外：公开接口保持稳定，内部怎么分文件是它自己的事。
 */
import { ThreadBoard } from '../threads/board.ts';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { DEFAULT_ENVIRONMENT_SETTINGS, RpcError } from '@marina/contracts';
import type {
  CommandErrorCode,
  CommandReceipt,
  EnvironmentSettings,
  EventEnvelope,
  EventPayload,
  InboxChange,
  InboxKind,
  InboxListing,
  InboxSummary,
  ProviderCapabilities,
  ProviderTarget,
  PrWatchStatus,
  ThreadState,
  ThreadSummary,
} from '@marina/contracts';
import type { ProviderEvent } from '@marina/provider-core';
import type { ResolvedCommand } from '../discover.ts';
import { Inbox } from '../inbox/index.ts';
import { Permissions } from '../permissions/index.ts';
import { Projects } from '../projects.ts';
import type { SessionRunner } from '../sessions.ts';
import type { EffectCompletion, InboxItem, Store } from '../store.ts';
import { Threads } from '../threads/index.ts';
import type { ThreadActivity } from '../threads/idle.ts';
import { registerMember, type SharedTree } from '../workspace/members.ts';
import { Workspace } from '../workspace/index.ts';
import { OutputBuffer } from '../output.ts';
import { effortMismatch, validateCommand } from '../validate.ts';
import { awaitingProvider as scheduled } from '@marina/contracts';
import { applyCommand, prepareCreate, PrepareReject, startTurn, type PreparedCreate } from './commands.ts';
import { leaveLettersInMailbox } from '../delivery.ts';
import { endPlan, readWork } from './work-mode.ts';
import { Sink, isTerminal, type Core, type KernelModules } from './core.ts';
import { applyProviderEvent } from './provider-events.ts';
import { recoverThreads } from './recovery.ts';
import { initBackground } from './background.ts';
import { ThreadWaits } from '../wake/runtime.ts';
import { CheckpointRestores } from './restore.ts';
import { ProviderChanges } from './switch-provider.ts';
import { initSideChats, sideConstraint } from './sides.ts';
import { listSummaries, summarize } from './summary.ts';

/** 触发器预检被撤销时立即结束等待。迟到的程序路径不再进入项目准备或建对话。 */
function pendingLaunch<T>(lookup: Promise<T>, signal?: AbortSignal) {
  if (!signal) return lookup;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    void lookup.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    if (signal.aborted) stop();
  });
}

export interface OrchestratorDeps {
  store: Store;
  hasWorkspaceJob?: (threadId: string) => boolean;
  onLimits?: (threadId: string, event: Extract<ProviderEvent, { type: 'usage.limits' }>) => void;
  /**
   * 装配好的领域模块。省略时编排器自己按默认方式建一套——这是给已经交付的模块测试保留的老式构造方式，
   * 那些测试自己接线（例如自己调 inbox.refresh），所以这种模式下编排器不替它们对收件箱对账。
   */
  modules?: KernelModules;
  environment?: { id: string; name: string };
  settings?: () => EnvironmentSettings;
  capabilities?: (driverId: string) => Readonly<ProviderCapabilities> | undefined;
  /** 把用户给的命令变成可直接启动的命令。找不到程序时返回 null。 */
  resolveCommand: (command: string[]) => Promise<ResolvedCommand | null>;
  normalizeCommand?: (id: string, command: string[]) => string[];
  defaultProgram?: (id: string) => string | undefined;
  hasDriver: (driverId: string) => boolean;
  validateLaunch?: (driverId: string, command: readonly string[], env?: Readonly<Record<string, string>>) => string | null;
  now?: () => number;
  newId?: () => string;
}

interface StatePatch {
  state: ThreadState;
  reason: string | null;
}

/** 工作区还没准备好时，第一条消息为什么没能启动智能体。 */
export type WorkspaceReadiness =
  | { ok: true }
  | { ok: false; reason: 'install-not-approved' | 'install-failed'; message: string; command?: string[] };

export class Orchestrator implements Core {
  delegation?: import('../delegation/service.ts').Delegations;
  readonly output = new OutputBuffer();
  readonly board: ThreadBoard;
  readonly store: Store;
  readonly waits: ThreadWaits;
  readonly modules: KernelModules;
  readonly environment: { id: string; name: string };
  private readonly deps: OrchestratorDeps;
  private runner: SessionRunner | null = null;
  private readonly restores = new CheckpointRestores(this, events => this.afterCommit(events));
  private readonly changes: ProviderChanges;
  private readonly listeners = new Set<(event: EventEnvelope) => void>();
  private readonly inboxListeners = new Set<(change: InboxChange) => void>();
  /** 每个线程名下还在跑的后台任务与子智能体。 */
  private readonly background = new Map<string, Set<string>>();
  /** 主动结束会话时预留的退出原因。 */
  private readonly exitReasons = new Map<string, string>();
  /** 切换了模式、等着重启会话的线程：等它这一轮结束、也不等人答复的时候再重启（FR-PRM-08）。 */
  private readonly restartWhenIdle = new Set<string>();
  /** 模块是显式装配的：编排器负责在事件提交后替收件箱对账。 */
  private readonly wired: boolean;

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
    this.changes = new ProviderChanges(this, deps, sink => {
      this.afterCommit(sink.committed);
      for (const action of sink.after) void this.runAfter(action);
    });
    this.store = deps.store;
    this.board = new ThreadBoard(deps.store.db);
    initSideChats(this.store.db);
    initBackground(this.store.db);
    this.wired = deps.modules !== undefined;
    this.modules = deps.modules ?? defaultModules(deps.store);
    this.environment = deps.environment ?? { id: '', name: '' };
    this.waits = new ThreadWaits(this, events => this.afterCommit(events), () => this.board.invalidate());
    // 统一收件箱自己算出变化，这里只负责转给传输层（FR-INB-06）。
    this.modules.inbox.subscribe((change) => {
      for (const listener of this.inboxListeners) listener(change);
    });
  }

  attach(runner: SessionRunner): void {
    this.runner = runner;
  }

  /** 订阅已提交的线程事件。监听器在事务提交之后才被调用。 */
  subscribe(listener: (event: EventEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 订阅收件箱的变化。它是全局通知，不属于某一个线程的事件流。 */
  onInboxChange(listener: (change: InboxChange) => void): () => void {
    this.inboxListeners.add(listener);
    return () => {
      this.inboxListeners.delete(listener);
    };
  }

  previewSwitch(id: string, target: ProviderTarget) {
    if (this.restores.busy(id)) throw new RpcError('conflict', '请等待检查点恢复完成');
    return this.changes.preview(id, target, this.runner);
  }

  /** 内部任务状态变化与对应的线程事件必须一起提交。 */
  jobUpdate(update: (sink: Sink) => void): void {
    const sink = this.store.transaction(tx => {
      const batch = new Sink(tx, this.now());
      update(batch);
      return batch;
    });
    if (sink.committed.length) this.afterCommit(sink.committed);
    for (const action of sink.after) void this.runAfter(action);
  }

  async execute(input: unknown, context: {
    bindNewThread?: (threadId: string, sink: Sink) => void;
    /** 主机自动任务专用。先把建对话和首条输入一起提交，再通知订阅者、启动智能体。 */
    firstMessage?: { commandId: string; text: string };
    createSignal?: AbortSignal;
    /** 仅限本机竞速调度。RPC 不接受自定义工作树起点。 */
    raceBase?: { ref: string; commit: string };
    /** 只允许委派调度器引用其已登记的父工作树，不接受外部路径。 */
    sharedTree?: SharedTree;
    /** 仅限主机内部，待程序和项目准备完成后复核前一步的有效证据。 */
    beforeCreateCommit?: () => Promise<void>;
    /** 仅供本机已认证的连接器提供，RPC 参数不能指定。 */
    approvalActor?: string;
  } = {}): Promise<CommandReceipt> {
    const validated = validateCommand(input, this.modules.profiles?.find.bind(this.modules.profiles));
    if (!validated.ok) {
      return { commandId: commandIdOf(input), ok: false, error: { code: validated.code, message: validated.message } };
    }
    const command = validated.command;
    const stored = this.store.getReceipt(command.commandId);
    if (stored) return stored;
    if ('threadId' in command && this.changes.busy(command.threadId) && command.type !== 'thread.switchProvider') {
      return this.reject(command, 'conflict', '正在切换智能体，请稍后再试');
    }
    // 同一恢复请求的重发由 Restore.run 按完整确认参数复用结果。不同请求仍在该处拒绝。
    if ('threadId' in command && this.restores.busy(command.threadId) && command.type !== 'checkpoint.revert') {
      return this.reject(command, 'conflict', '正在核对并恢复检查点，请等恢复结束。');
    }
    const sideIssue = sideConstraint(this, command);
    if (sideIssue) return this.reject(command, 'conflict', sideIssue);
    const managed = this.delegation?.check(command);
    if (managed) return this.reject(command, managed.code, managed.message);
    if (command.type === 'checkpoint.revert') return this.restores.run(command, this.runner);
    if (command.type === 'thread.switchProvider') return this.changes.run(command, this.runner);
    if (command.type === 'thread.interrupt' && this.delegation?.interrupt(command.threadId) &&
        !this.hasSession(command.threadId) && !scheduled(this.store.getThread(command.threadId)!)) {
      return this.store.transaction(tx => {
        const accepted = { ok: true, commandId: command.commandId, warning: null } as const;
        tx.putReceipt(command.commandId, accepted);
        return accepted;
      });
    }

    let launch: ResolvedCommand | null = null;
    let prepared: PreparedCreate | null = null;
    if (command.type === 'thread.create') {
      if (!this.deps.hasDriver(command.driverId)) {
        return this.reject(command, 'invalid_params', `没有名为“${command.driverId}”的驱动`);
      }
      const invalidLaunch = this.deps.validateLaunch?.(command.driverId, command.command, command.env);
      if (invalidLaunch) return this.reject(command, 'invalid_params', invalidLaunch);
      if (command.effort && !this.capabilities(command.driverId)?.supportsTurnEffort) {
        return this.reject(command, 'unsupported', '此驱动不支持设置推理强度');
      }
      const issue = effortMismatch(command.driverId, command.model, command.effort);
      if (issue) return this.reject(command, 'unsupported', issue);
      if (command.model !== undefined) {
        if (!this.capabilities(command.driverId)?.supportsModelSelection) {
          return this.reject(command, 'unsupported', '此驱动不支持指定模型');
        }
        if (/^[\s-]|[\x00-\x1f\x7f]/.test(command.model)) {
          return this.reject(command, 'invalid_params', '模型标识不能以空白或短横线开头，也不能包含控制字符');
        }
        if (command.driverId === 'claude' && command.command.slice(1).some((arg) => arg === '--model' || arg.startsWith('--model='))) {
          return this.reject(command, 'invalid_params', '模型与启动参数里的 --model 只能填一个');
        }
      }
      if (command.projectRoot === undefined && !isDirectory(command.cwd)) {
        return this.reject(command, 'invalid_params', `cwd 不是已存在的目录：${command.cwd}`);
      }
      const normalized = this.deps.normalizeCommand?.(command.driverId, command.command) ?? command.command;
      context.createSignal?.throwIfAborted();
      launch = await pendingLaunch(this.deps.resolveCommand(normalized), context.createSignal);
      context.createSignal?.throwIfAborted();
      if (launch === null) {
        return this.reject(
          command,
          'not_found',
          command.providerInstanceId ? '找不到实例程序，请在本机检查实例设置'
            : `找不到程序“${command.command[0] ?? ''}”，请检查设置中的程序路径、服务进程与登录 shell 的 PATH`,
        );
      }
      try {
        prepared = await prepareCreate(this, command, launch, context.raceBase, context.sharedTree);
      } catch (error) {
        if (error instanceof PrepareReject) return this.reject(command, error.code, error.message, error.data);
        throw error;
      }
    }

    // 事务里才拿得到 Tx，所以事件累积器在事务里建；用容器装着，事务之外才读得到。
    const holder: { sink: Sink | null } = { sink: null };
    let receipt: CommandReceipt;
    try {
      if (command.type === 'thread.create') {
        context.createSignal?.throwIfAborted();
        if (context.beforeCreateCommit) {
          await pendingLaunch(context.beforeCreateCommit(), context.createSignal);
          context.createSignal?.throwIfAborted();
        }
      }
      receipt = this.store.transaction((tx) => {
        // 上面的 await 期间，同一个命令的重试可能已经落库，事务里再查一次。
        const again = this.store.getReceipt(command.commandId);
        if (again) return again;
        if (command.type === 'thread.create' && command.providerInstanceId &&
            this.modules.profiles?.find(command.providerInstanceId)?.updatedAt !== command.instanceRevision) {
          return { commandId: command.commandId, ok: false, error: { code: 'conflict', message: '创建期间实例设置已改变，请重新确认后再试' } };
        }
        const sink = new Sink(tx, this.now());
        holder.sink = sink;
        const result = applyCommand(this, tx, command, launch, prepared, sink, undefined, context.approvalActor);
        if (result.ok) {
          if (result.threadId && command.type === 'thread.create') {
            if (context.sharedTree) registerMember(this, result.threadId, context.sharedTree);
            context.bindNewThread?.(result.threadId, sink);
            if (context.firstMessage) {
              const { commandId, text } = context.firstMessage;
              const first = validateCommand({ type: 'thread.send', threadId: result.threadId, commandId, text });
              if (!first.ok || first.command.type !== 'thread.send') throw new Error('首条任务消息无效');
              const issue = sideConstraint(this, first.command) ?? this.delegation?.check(first.command)?.message;
              if (issue) throw new Error(issue);
              const sent = applyCommand(this, tx, first.command, null, null, sink);
              if (!sent.ok) throw new Error(sent.error.message);
              tx.putReceipt(commandId, sent);
            }
          }
          tx.putReceipt(command.commandId, result);
        }
        return result;
      });
    } catch (error) {
      await prepared?.cleanup();
      throw error;
    }
    // 线程最后没有建成：准备阶段建好的工作树不能留着占地方。
    if (prepared !== null && (!receipt.ok || holder.sink === null)) await prepared.cleanup();

    const sink = holder.sink;
    this.afterCommit(sink?.committed ?? []);
    for (const action of sink?.after ?? []) await this.runAfter(action);
    if (receipt.ok) this.runner?.pump();
    return receipt;
  }

  /** 提供方发来一个事实：落库、更新投影、通知订阅者，再把由此产生的副作用送出去。 */
  recordProviderEvent(threadId: string, event: ProviderEvent): void {
    if (this.store.getThread(threadId) === null) return;
    // 额度属于整个账号，不能随线程历史或实时订阅发送给访客。
    if (event.type === 'usage.limits') {
      this.deps.onLimits?.(threadId, event);
      return;
    }
    // 原始命令输出走独立通道，不进事件流（§7.5）。
    if (event.type === 'output') {
      this.output.append(threadId, event.data, this.now());
      return;
    }
    if (event.type === 'exited') this.output.clear(threadId);
    const sink = this.store.transaction((tx) => {
      const created = new Sink(tx, this.now());
      applyProviderEvent(this, tx, threadId, event, created);
      return created;
    });
    // 未接纳的重复结束不能释放其他回合的实例名额或清除限流。
    if (event.type === 'turn.ended' && sink.committed.length === 0) return;
    this.runner?.observe(threadId, event);
    this.afterCommit(sink.committed);
    for (const action of sink.after) void this.runAfter(action);
    // 裁决可能产生了要送出的答复或追问（自动放行、回合结束后送出排队消息）。
    if (event.type === 'permission.request' || event.type === 'turn.ended' || event.type === 'exited' || event.type === 'rateLimited') {
      this.runner?.pump();
    }
  }

  beginScheduledTurn(threadId: string): number {
    const thread = this.store.getThread(threadId);
    if (!thread || thread.isArchived || !scheduled(thread)) throw new Error('待发回合状态已变化，已停止发送');
    const { sink, seq } = this.store.transaction(tx => {
      const next = new Sink(tx, this.now());
      const seq = startTurn(this, tx, threadId, thread.cwd, next);
      return { sink: next, seq };
    });
    this.afterCommit(sink.committed);
    return seq;
  }

  cancelPreparation(threadId: string): void {
    this.runner?.cancelPreparation(threadId);
  }

  resumeQueuedTurns(): void { this.runner?.pump(); }

  /** 副作用执行完成或失败时用：把结果写成事件，不让它悄悄消失。 */
  commit(threadId: string, events: EventPayload[], state?: StatePatch, completion?: EffectCompletion): void {
    const committed = this.store.transaction((tx) => {
      const sink = new Sink(tx, this.now());
      for (const payload of events) sink.add(threadId, payload);
      if (completion) tx.updateEffect(completion.id, completion.status, completion.lastError);
      if (state?.reason === 'delivery-rejected') {
        // 提供方明确拒收，不生成检查点，不唤醒排队消息，也不把计划残留给下一次发送。
        leaveLettersInMailbox(this, threadId, sink);
        const plan = endPlan(this.store.db, threadId, false, false);
        sink.add(threadId, { type: 'turn.end', turnId: String(tx.currentTurn(threadId)), reason: 'error',
          ...(plan ? { plan: true as const } : {}) });
      }
      if (state) sink.setState(threadId, state.state, state.reason);
      return sink.committed;
    });
    this.afterCommit(committed);
  }

  /** 启动时的恢复（§7.2）。 */
  recover(): void {
    this.afterCommit(recoverThreads(this));
    this.waits.recover();
  }

  listThreads(includeArchived = false): ThreadSummary[] {
    return listSummaries(this, includeArchived);
  }

  getThread(threadId: string): ThreadSummary | null {
    const thread = this.store.getThread(threadId);
    return thread === null ? null : summarize(this, thread);
  }

  /**
   * 首屏的待办队列，来自统一收件箱投影。线上的标识叫 id，投影里叫 key。
   * 给了 threadId 就只看那一个线程的待办：访客链接只能看被分享的那个线程（FR-RMT-10）。
   */
  inboxListing(options: { includeSnoozed?: boolean; kinds?: readonly InboxKind[]; projectRoot?: string; threadId?: string } = {}): InboxListing {
    const listing = this.modules.inbox.list(options);
    const titles = new Map(this.store.listThreads({ includeArchived: true }).map((thread) => [thread.id, thread.title]));
    const requests = new Map(this.store.listOpenInboxItems().map((item) => [item.id, item.requestId]));
    const scoped = options.threadId === undefined ? listing.items : listing.items.filter((entry) => entry.threadId === options.threadId);
    const items = scoped.map((entry) => {
      const { key, ...rest } = entry;
      // 请求类待办的条目标识就是内核里那条请求的标识，据此带上提供方的请求标识，界面用它把首屏的卡和线程里的请求对上。
      const requestId = requests.get(key) ?? null;
      return { ...rest, id: key, requestId, threadTitle: titles.get(entry.threadId) ?? entry.threadTitle };
    });
    // 汇总按筛完的算，不从数量上泄露别的线程有什么。
    const summary = options.threadId === undefined ? listing.summary : tally(items.filter((item) => (item.snoozedUntil ?? 0) <= listing.asOf));
    return { revision: listing.revision, asOf: listing.asOf, items, summary };
  }

  /** 一个线程的检查点（FR-WS-05）。标识就是它在线程内的序号。 */
  checkpoints(threadId: string) {
    const thread = this.store.getThread(threadId);
    const items = this.modules.workspace.listCheckpoints(threadId, thread?.cwd);
    if (!items.length) return [];
    const details = this.restores.details(this.runner, thread);
    return items.map((checkpoint) => ({
        ...details(checkpoint),
        id: String(checkpoint.seq),
        turnId: checkpoint.turnId ?? null,
        seq: checkpoint.seq,
        label: checkpoint.label ?? '',
        createdAt: checkpoint.createdAt,
        filesChanged: checkpoint.filesChanged,
      }));
  }

  /** 往原始终端里写按键。不经消息入口：不补回车，也不替用户启动会话。 */
  terminalInput(threadId: string, data: string): void {
    const thread = this.getThread(threadId);
    if (!thread) throw new RpcError('not_found', '线程不存在');
    if (thread.isArchived) throw new RpcError('conflict', '线程已归档');
    if (!this.runner?.has(threadId)) throw new RpcError('no_session', '会话尚未启动，请先发送一条消息');
    if (!isTerminal(thread.provider.capabilities)) throw new RpcError('unsupported', '该会话没有原始终端输入');
    try {
      this.runner.writeRaw(threadId, data);
    } catch (error) {
      throw new RpcError('unsupported', error instanceof Error ? error.message : '写入失败');
    }
  }

  /** 还没人处理的请求类待办（审批与提问）。状态类的待办在收件箱投影里，见 inboxListing。 */
  openInboxItems(): InboxItem[] {
    return this.store.listOpenInboxItems();
  }

  readEvents(threadId: string, fromSeq: number, limit: number): EventEnvelope[] {
    return this.store.readEvents(threadId, fromSeq, limit);
  }

  /**
   * 启动会话之前确认工作区已经就绪：需要安装的先装完（FR-WS-11）。
   * 项目声明的安装命令没经人批准不会执行，这时把那条命令原样告诉调用方，让它去问人。
   */
  async ensureWorkspaceReady(threadId: string): Promise<WorkspaceReadiness> {
    const { workspace } = this.modules;
    if (workspace.isReady(threadId)) return { ok: true };
    this.commit(threadId, [], { state: 'running', reason: 'installing' });
    const result = await workspace.runInstall(threadId);
    if (result.ok) return { ok: true };
    if (result.code === 'not-approved') {
      return {
        ok: false,
        reason: 'install-not-approved',
        message: `${result.message}${result.command === undefined ? '' : `。要执行的命令：${result.command.join(' ')}`}`,
        ...(result.command === undefined ? {} : { command: result.command }),
      };
    }
    return { ok: false, reason: 'install-failed', message: result.message };
  }

  /** 启动闲置回收：会话闲置一段时间后自动结束，线程记录保留（FR-THR-08）。 */
  startIdleReclaim(): void {
    const { reclaimer } = this.modules.threads;
    reclaimer.subscribe((decisions) => {
      for (const decision of decisions) this.endSession(decision.threadId, 'reclaimed:idle');
    });
    reclaimer.start(() => this.activitySnapshot());
  }

  /** 闲置回调用的事实来源：每个活着的线程此刻在忙什么。 */
  activitySnapshot(): ThreadActivity[] {
    const { threads } = this.modules;
    const snapshot: ThreadActivity[] = [];
    for (const thread of this.store.listThreads()) {
      if (thread.isArchived || !this.runner?.has(thread.id)) continue;
      const terminal = isTerminal(this.capabilities(thread.driverId));
      snapshot.push({
        threadId: thread.id,
        sessionAlive: true,
        // 终端型驱动读不出回合边界，只能当它一直在忙，不回收。
        busy: terminal || thread.status === 'running' || !!this.delegation?.uncertain(thread.id),
        openRequests: this.store.listOpenInboxItems(thread.id).length,
        backgroundTasks: this.background.get(thread.id)?.size ?? 0,
        pendingMessages: threads.queue.pending(thread.id).length,
        holds: threads.queue.holds(thread.id).length,
        lastActivityAt: threads.lastActivity(thread.id),
      });
    }
    return snapshot;
  }

  // ---------- Core：裁决与事件处理共用的事实来源 ----------

  capabilities(driverId: string): Readonly<ProviderCapabilities> | undefined {
    return this.deps.capabilities?.(driverId);
  }

  now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  newId(): string {
    return this.deps.newId?.() ?? randomUUID();
  }

  settings(): EnvironmentSettings {
    return this.deps.settings?.() ?? DEFAULT_ENVIRONMENT_SETTINGS;
  }

  hasSession(threadId: string): boolean {
    return this.runner?.has(threadId) ?? false;
  }

  sessionInUse(threadId: string): boolean {
    return !!this.runner?.usesWorkspace(threadId);
  }

  usesWorkspace(threadId: string): boolean {
    return this.restores.busy(threadId) || this.changes.busy(threadId) ||
      !!this.runner?.usesWorkspace(threadId) || this.hasWorkspaceJob(threadId);
  }

  hasBackground(threadId: string) { return !!this.background.get(threadId)?.size; }

  /** PR 自动唤醒按实际发送时的状态决定。不能代答、执行未确认计划，或进入账号等待队列。 */
  prWakeWait(thread: ThreadSummary): PrWatchStatus['deferred'] {
    const id = thread.id;
    if (thread.isArchived || !this.runner) return 'unavailable';
    if (this.store.listOpenInboxItems(id).length) return 'approval';
    if (thread.status === 'failed') return 'failed';
    if (['running', 'waiting'].includes(thread.status) || this.changes.busy(id) || this.restores.busy(id) ||
        this.restartPending(id) || this.hasBackground(id) || this.delegation?.uncertain(id) ||
        this.modules.threads.queue.pending(id).length) return 'busy';
    if (readWork(this.store.db, id)?.plan) return 'plan';
    return this.runner.providerWait(thread.provider.instanceId);
  }

  hasWorkspaceJob(threadId: string): boolean {
    return this.hasBackground(threadId) || !!this.delegation?.uncertain(threadId) || !!this.deps.hasWorkspaceJob?.(threadId);
  }

  async closeChanges(): Promise<void> { await Promise.all([this.restores.close(), this.changes.close()]); }
  recoverRestores(): void { this.restores.journal.recover(); }

  sessionSupportsModeSwitch(threadId: string): boolean {
    return this.runner?.supportsModeSwitch(threadId) ?? false;
  }

  endSession(threadId: string, reason: string): void {
    this.restartWhenIdle.delete(threadId);
    this.exitReasons.set(threadId, reason);
    this.runner?.end(threadId);
  }

  takeExitReason(threadId: string): string | null {
    const reason = this.exitReasons.get(threadId) ?? null;
    this.exitReasons.delete(threadId);
    return reason;
  }

  deferRestart(threadId: string): void {
    this.restartWhenIdle.add(threadId);
  }

  restartPending(threadId: string): boolean {
    return this.restartWhenIdle.has(threadId);
  }

  takeDeferredRestart(threadId: string): boolean {
    return this.restartWhenIdle.delete(threadId);
  }

  noteBackground(threadId: string, taskId: string | null, started: boolean): void {
    if (taskId === null || !started) {
      if (taskId === null) this.background.delete(threadId);
      else {
        const tasks = this.background.get(threadId);
        tasks?.delete(taskId);
        if (!tasks?.size) this.background.delete(threadId);
      }
      return;
    }
    let tasks = this.background.get(threadId);
    if (tasks === undefined) {
      tasks = new Set();
      this.background.set(threadId, tasks);
    }
    tasks.add(taskId);
  }

  // ---------- 内部 ----------

  /** 事务提交之后：通知订阅者、刷新收件箱投影、记一笔活动。 */
  private afterCommit(events: EventEnvelope[]): void {
    // 监听器看到的是已经提交的完整一批事件。回收、就绪判断和验证都使用相同的活跃任务集合。
    for (const { threadId, seq, payload } of events) {
      if (payload.type === 'background.started') this.noteBackground(threadId, String(seq), true);
      if (payload.type === 'background.ended') this.noteBackground(threadId, String(payload.startedSeq), false);
    }
    const awakened = this.waits.observe(events);
    if (awakened.length) events = [...events, ...awakened];
    for (const event of events) {
      for (const listener of this.listeners) listener(event);
      this.modules.threads.touch(event.threadId, event.at);
    }
    // 有事件提交之后就对一次账；有变化才会发出 inbox.changed（FR-INB-06）。
    // 老式构造的编排器不替调用方对账：调用方自己接着收件箱，两个实例各对一次会让修订号涨两遍。
    if (this.wired) this.modules.inbox.refresh();
  }

  private async runAfter(action: () => void | Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      // 事务已经提交，这里的失败不能撤销它；记下来，不让进程崩掉。
      console.error('[marina] 命令提交后的收尾失败了：', error);
    }
  }

  private reject(command: { commandId: string }, code: CommandErrorCode, message: string, data?: unknown): CommandReceipt {
    return {
      commandId: command.commandId,
      ok: false,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    };
  }
}

/** 按筛完的待办重算汇总（与收件箱投影的算法一致）。 */
function tally(items: InboxListing['items']): InboxSummary {
  const byKind: Record<InboxKind, number> = { approval: 0, failed: 0, question: 0, waiting: 0, review: 0 };
  let oldestWaitedMs = 0;
  for (const item of items) {
    byKind[item.kind] += 1;
    oldestWaitedMs = Math.max(oldestWaitedMs, item.waitedMs);
  }
  return { total: items.length, byKind, oldestWaitedMs };
}

function commandIdOf(input: unknown): string {
  if (typeof input === 'object' && input !== null) {
    const { commandId } = input as { commandId?: unknown };
    if (typeof commandId === 'string') return commandId;
  }
  return '';
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 老式构造（没有显式装配）时按默认方式建的一套模块。闲置回收不启动，要由调用方显式开启。 */
function defaultModules(store: Store): KernelModules {
  const environment = { id: '', name: '' };
  return {
    workspace: new Workspace(store.db),
    threads: new Threads(store.db, { idleMs: null }),
    permissions: new Permissions(store.db),
    inbox: new Inbox(store.db, { store, environment }),
    projects: new Projects(store.db),
  };
}
