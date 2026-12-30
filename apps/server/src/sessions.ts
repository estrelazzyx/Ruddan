import type { DeliveryReceipt, ProviderAdapter, ProviderEvent, ProviderSession } from '@marina/provider-core';
import type { EventPayload, ThreadState } from '@marina/contracts';
import type { WorkspaceReadiness } from './orchestrator/index.ts';
import type { EffectRow, EffectCompletion, Store, ThreadSpec } from './store.ts';
import { deliveryEvents, isLetter, waitingForWrite } from './delivery.ts';
import { ProviderScheduler } from './providers/scheduler.ts';
import { requiredResumeTurn } from './orchestrator/positions.ts';
import type { Profiles } from './providers/profiles.ts';

export interface SessionRunnerDeps {
  store: Store;
  environment?: (spec: ThreadSpec) => Record<string, string> | undefined;
  profiles?: Pick<Profiles, 'find' | 'supportedFlags'>;
  beginScheduledTurn?: (threadId: string) => number;
  /** 独立宿主中的驱动只在用户显式结束时停止。 */
  hosted?: { id: string; prepare: () => Promise<ProviderAdapter> };
  adapters: ReadonlyMap<string, ProviderAdapter>;
  /** 把提供方发来的事实交给编排器落库。 */
  record: (threadId: string, event: ProviderEvent) => void;
  /** 副作用完成、失败时把结果作为事件落库并通知订阅者。 */
  commit: (
    threadId: string,
    events: EventPayload[],
    state?: { state: ThreadState; reason: string | null },
    completion?: EffectCompletion,
  ) => void;
  /**
   * 启动会话之前确认工作区就绪，可能要等项目声明的安装命令跑完（FR-WS-11）。
   * 等的时候只挡住这个线程，别的线程照常。省略时视为总是就绪。
   */
  ensureReady?: (threadId: string) => Promise<WorkspaceReadiness>;
}

/**
 * 按需启动并持有提供方会话，执行已提交的副作用。
 * 副作用按提交顺序执行。没有异步前置步骤时，一次 pump 全部同步跑完；
 * 某个线程要等工作区时，它名下还没执行的副作用原地等着，别的线程不受影响。
 */
export class SessionRunner {
  private readonly live = new Map<string, ProviderSession>();
  /** 已经下令结束、退出事件还没到的会话。不能再往里写，新消息要等新的会话。 */
  private readonly ending = new Set<string>();
  /** 每次启动独有的标记。旧会话从退出到下一次启动之间也不能再写入。 */
  private readonly generations = new Map<string, symbol>();
  /** 工作区已经确认就绪的线程，不必每个会话再问一遍。 */
  private readonly ready = new Set<string>();
  /** 正在等工作区的线程。 */
  private readonly blocked = new Set<string>();
  /** 正在等工作区的那几条副作用。 */
  private readonly waiting = new Set<number>();
  private readonly preparing = new Map<string, number>();
  private readonly flags = new Map<string, readonly string[]>();
  private readonly scheduler?: ProviderScheduler;
  /** 等回执时，副作用仍在数据库里。不得重复发送，也不能拦住停止和审批。 */
  private readonly awaitingReceipt = new Set<number>();
  private hostedAdapter?: ProviderAdapter;
  private readonly deps: SessionRunnerDeps;
  private pumping = false;
  /** 本次执行期间又有人要求执行：跑完这一轮再来一轮。 */
  private again = false;
  private closing = false;

  constructor(deps: SessionRunnerDeps) {
    this.deps = deps;
    if (deps.profiles) this.scheduler = new ProviderScheduler(deps.profiles, () => this.pump());
  }

  observe(threadId: string, event: ProviderEvent): void {
    this.scheduler?.observe(threadId, event);
  }

  cancelPreparation(threadId: string): void {
    const row = this.preparing.get(threadId);
    if (row !== undefined) this.waiting.delete(row);
    this.preparing.delete(threadId);
    this.flags.delete(threadId);
    this.blocked.delete(threadId);
    this.scheduler?.release(threadId);
  }

  has(threadId: string): boolean {
    return this.live.has(threadId) && !this.ending.has(threadId);
  }

  /** 即使已经发出结束请求，也要等退出或初始化结束后才能清理目录。 */
  usesWorkspace(threadId: string): boolean {
    return this.live.has(threadId) || this.blocked.has(threadId);
  }

  providerWait(instanceId: string | null) {
    if (this.closing || (instanceId && !this.scheduler)) return 'unavailable' as const;
    return instanceId ? this.scheduler?.waitReason(instanceId) : undefined;
  }

  canFork(driverId: string): boolean {
    const adapter = this.deps.adapters.get(driverId);
    return !this.closing && adapter?.capabilities.supportsRollback === true && !!adapter.forkForRollback;
  }

  /** 使用原线程的程序与隔离环境。准备分支本身不占用一个模型回合。 */
  async forkForRollback(spec: ThreadSpec, sessionId: string, providerTurnId: string, signal: AbortSignal) {
    const driver = this.deps.adapters.get(spec.driverId);
    if (!this.canFork(spec.driverId) || !driver?.forkForRollback || signal.aborted) {
      throw new Error('驱动不能续接到该回合');
    }
    return driver.forkForRollback({
      threadId: spec.id, command: spec.command, cwd: spec.cwd, mode: spec.mode, model: spec.model,
      env: this.deps.environment?.(spec) ?? spec.env ?? undefined,
      resumeSessionId: sessionId, providerTurnId, signal,
    });
  }

  /** 执行全部待执行的副作用。 */
  pump(): void {
    if (this.closing) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      for (const effect of this.deps.store.listPendingEffects()) {
        if (this.closing) break;
        if (this.awaitingReceipt.has(effect.id)) continue;
        if (this.blocked.has(effect.threadId)) {
          // 这个线程还在等工作区。结束它的会话可以打断等待；它其余的副作用等安装结束再说。
          if (effect.effect.type === 'kill') this.unblock(effect.threadId, effect.id);
          else continue;
        }
        if (!this.runEffect(effect)) this.blocked.add(effect.threadId);
      }
    } finally {
      this.pumping = false;
    }
    if (this.again) {
      this.again = false;
      this.pump();
    }
  }

  /** 原始按键不能重放；不经消息入口添加回车，不启动替代会话。 */
  writeRaw(threadId: string, data: string): void {
    const session = this.live.get(threadId);
    if (!session) throw new Error('会话尚未启动，请先发送一条消息');
    if (!session.writeRaw) throw new Error('该提供方不支持原始终端输入');
    session.writeRaw(data);
  }

  /** 活着的会话能不能即时切换运行模式（FR-PRM-08）。 */
  supportsModeSwitch(threadId: string): boolean {
    return typeof this.live.get(threadId)?.setMode === 'function';
  }

  /** 结束会话但不归档线程（闲置回收、切换模式后的重启用）。线程记录保留，下一条消息会重新启动会话。 */
  end(threadId: string): void {
    this.ready.delete(threadId);
    const session = this.live.get(threadId);
    if (session === undefined) return;
    this.ending.add(threadId);
    try {
      session.kill();
    } catch (error) {
      // 没能下令结束：当它已经不在了，免得之后的消息一直往一个“正在结束”的会话里送。
      this.live.delete(threadId);
      this.ending.delete(threadId);
      throw error;
    }
  }

  /** 不执行安装、不构造输入，等宿主确认并回放后再开放客户端访问。 */
  async restore(threadId: string, adapter: ProviderAdapter): Promise<void> {
    const spec = this.deps.store.getThreadSpec(threadId);
    if (!spec || spec.driverId !== this.deps.hosted?.id || this.deps.store.isArchived(threadId)
        || this.closing || this.live.has(threadId)) return;
    await new Promise<void>(resolve => { this.start(spec, adapter, resolve); });
  }

  /** 服务关闭时释放本机驱动，独立宿主继续运行。 */
  killAll(): void {
    this.closing = true;
    this.flags.clear();
    this.scheduler?.close();
    for (const [threadId, session] of this.live) {
      this.live.delete(threadId);
      if (this.deps.hosted && this.deps.store.getThreadSpec(threadId)?.driverId === this.deps.hosted.id) continue;
      session.kill();
    }
  }

  /** 返回 false 表示这一条还没完成：它在等工作区，就绪之后会自己再来执行。 */
  private runEffect(row: EffectRow): boolean {
    const { threadId, effect } = row;
    if (this.waiting.has(row.id)) return false;
    let writing = false;
    try {
      const spec = this.deps.store.getThreadSpec(threadId);
      if (spec === null) throw new Error('线程不存在');
      if (effect.type === 'send' && effect.messageId && isLetter(effect.messageId) &&
          this.deps.adapters.get(spec.driverId)?.capabilities.output !== 'structured') {
        throw new Error('协作消息只保留在邮箱，不会作为终端输入');
      }
      const scheduled = effect.type === 'send' && effect.scheduled;
      if (scheduled) {
        if (!spec.providerInstanceId || !this.scheduler || !this.deps.beginScheduledTurn) throw new Error('无法为此实例分配回合');
        const admitted = this.scheduler.admit(threadId, spec.providerInstanceId, row.id, reason =>
          this.deps.commit(threadId, [], { state: 'running', reason }));
        // 尚未取得名额，保留原始待发指令。下一次释放、取消或限流结束后重试。
        if (!admitted) return true;
      }
      let session = this.live.get(threadId) ?? null;
      // 正在结束的会话不算数：这条输入要么开启新的会话，要么作为答复报“没送到”。
      if (this.ending.has(threadId)) session = null;
      const launch = session === null && (effect.type === 'send' || effect.type === 'respond' || effect.type === 'startTerminal');
      if (launch && this.deps.ensureReady !== undefined && !this.ready.has(threadId)) {
        this.waiting.add(row.id);
        this.preparing.set(threadId, row.id);
        void this.awaitReady(row);
        return false;
      }
      if (effect.type === 'send' && scheduled) effect.startedSeq = this.deps.beginScheduledTurn!(threadId);
      if (launch) {
        session = this.start(spec, spec.driverId === this.deps.hosted?.id ? this.hostedAdapter : this.deps.adapters.get(spec.driverId),
          undefined, effect.type === 'send' && effect.requireResume === true);
      }

      if (effect.type === 'startTerminal') {
        // 只确认会话已创建。给 PTY 写空字符串也会被驱动转换成一次回车。
        this.require(session);
      } else if (effect.type === 'send') {
        const provider = this.require(session);
        // 有些长驻驱动仅对当前回合应用覆盖值。下一轮显式带回线程上已确认的模型。
        const perTurn = this.deps.adapters.get(spec.driverId)?.capabilities.supportsTurnModel;
        const model = effect.model ?? (perTurn ? spec.model ?? undefined : undefined);
        writing = true;
        if (provider.writeWithReceipt) {
          const receipt = provider.writeWithReceipt(effect.text, effect.images, model, spec.effort, effect.plan);
          this.awaitingReceipt.add(row.id);
          void this.acceptReceipt(row, receipt);
          return true;
        }
        provider.write(effect.text, effect.images, model, spec.effort, effect.plan);
        writing = false;
      } else if (effect.type === 'respond') {
        this.require(session).respond(effect.requestId, effect.response);
      } else if (effect.type === 'interrupt') {
        this.require(session).interrupt();
      } else if (effect.type === 'resize') {
        this.require(session).resize(effect.cols, effect.rows);
      } else if (effect.type === 'setMode') {
        // 驱动做不到即时切换时什么都不做；这一点在建命令时已经告诉过用户了。
        this.require(session).setMode?.(effect.mode);
      } else {
        session?.kill();
      }
      const delivered = deliveryEvents(effect, { state: 'sent', detail: null });
      this.deps.commit(threadId, delivered, undefined, { id: row.id, status: 'done', lastError: null });
      return true;
    } catch (error) {
      this.fail(row, describe(error), undefined, writing);
      return true;
    }
  }

  private async acceptReceipt(row: EffectRow, pending: Promise<DeliveryReceipt>): Promise<void> {
    const receipt = await pending.catch((): DeliveryReceipt => ({
      state: 'unconfirmed', detail: '未收到提供方的确认，请检查线程记录，避免重复发送。',
    }));
    this.awaitingReceipt.delete(row.id);
    if (this.closing || !this.deps.store.listPendingEffects().some(item => item.id === row.id)) return;
    const { effect } = row;
    if (receipt.state === 'failed') {
      this.fail(row, receipt.detail || '提供方未接收这条消息', undefined, true);
      return;
    }
    const status = receipt.state === 'sent' ? 'done' : 'voided';
    const events = deliveryEvents(effect, receipt);
    this.deps.commit(row.threadId, events, undefined, { id: row.id, status, lastError: receipt.detail });
  }

  /** 等工作区就绪，然后接着执行排着的那条副作用。 */
  private async awaitReady(row: EffectRow): Promise<void> {
    const { threadId, effect } = row;
    let readiness: WorkspaceReadiness | { ok: false; reason: 'spawn-failed'; message: string };
    try {
      readiness = await (this.deps.ensureReady as (id: string) => Promise<WorkspaceReadiness>)(threadId);
    } catch (error) {
      readiness = { ok: false, reason: 'install-failed', message: describe(error) };
    }
    if (this.closing || !this.waiting.has(row.id)) return;
    if (readiness.ok && effect.type === 'send' && effect.scheduled && this.deps.profiles) {
      try {
        const spec = this.deps.store.getThreadSpec(threadId)!;
        const flags = await this.deps.profiles.supportedFlags(spec);
        if (!this.closing && this.waiting.has(row.id)) this.flags.set(threadId, flags);
      } catch (error) {
        readiness = { ok: false, reason: 'spawn-failed', message: describe(error) };
      }
    }
    const hosted = this.deps.hosted;
    if (!this.closing && readiness.ok && hosted && this.deps.store.getThreadSpec(threadId)?.driverId === hosted.id) {
      try {
        this.hostedAdapter = await hosted.prepare();
      } catch (error) {
        readiness = { ok: false, reason: 'spawn-failed', message: describe(error) };
      }
    }
    if (!this.waiting.delete(row.id)) return;
    this.preparing.delete(threadId);
    this.blocked.delete(threadId);
    if (this.closing) return;
    // 等待期间这条副作用已经被结束会话的指令作废了。
    if (!this.deps.store.listPendingEffects().some((pending) => pending.id === row.id)) {
      this.pump();
      return;
    }
    if (!readiness.ok) {
      // 安装命令没经人批准，或装失败了：不启动智能体，把原因与那条命令原样告诉用户。
      this.fail(row, readiness.message, readiness.reason);
      this.pump();
      return;
    }
    this.ready.add(threadId);
    this.pump();
  }

  /** 结束一个正在等工作区的线程的会话：把它名下更早的副作用作废，让“结束”这一条得以执行。 */
  private unblock(threadId: string, keepId: number): void {
    this.cancelPreparation(threadId);
    for (const row of this.deps.store.listPendingEffects()) {
      if (row.threadId !== threadId || row.id === keepId || this.awaitingReceipt.has(row.id)) continue;
      this.waiting.delete(row.id);
      this.deps.commit(
        threadId,
        deliveryEvents(row.effect, { state: 'failed', detail: '会话在工作区准备好之前被结束，这条消息没有送出' }),
        undefined,
        { id: row.id, status: 'voided', lastError: '会话在工作区准备好之前被结束' },
      );
    }
  }

  private start(spec: ThreadSpec, adapter: ProviderAdapter | undefined, ready?: () => void, requireResume = false): ProviderSession {
    if (adapter === undefined) throw new Error(`没有名为“${spec.driverId}”的驱动`);
    const supportedFlags = this.flags.get(spec.id);
    this.flags.delete(spec.id);
    // 在启动之前先换代：被取代的旧会话从这一刻起再报什么都不算数，哪怕它的退出事件先到。
    const generation = Symbol();
    this.generations.set(spec.id, generation);
    this.ending.delete(spec.id);
    const requiredTurnId = adapter.capabilities.supportsRollback ? requiredResumeTurn(this.deps.store.db, spec) : undefined;
    const session = adapter.startSession(
      {
        threadId: spec.id,
        ...(requiredTurnId ? { requiredTurnId } : {}),
        ...(requireResume ? { requireResume: true } : {}),
        ...(supportedFlags ? { supportedFlags } : {}),
        command: spec.command,
        cwd: spec.cwd,
        env: this.deps.environment?.(spec) ?? spec.env ?? undefined,
        // 运行模式与提供方自己的会话标识原样交给驱动：怎么用是驱动的事，用不上就忽略。
        mode: spec.mode,
        model: spec.model,
        resumeSessionId: spec.resumeSessionId,
      },
      (event) => {
        if (event.type === 'started' || event.type === 'exited') ready?.();
        if (this.closing) return;
        if (this.generations.get(spec.id) !== generation) return;
        if (event.type === 'exited') this.generations.delete(spec.id);
        // 宿主断开时进程状态未知，释放失效的连接，后续输入重新连接。
        if (event.type === 'exited' || (event.type === 'turn.ended' && this.live.get(spec.id)?.alive === false)) {
          this.live.delete(spec.id);
          this.ready.delete(spec.id);
          this.ending.delete(spec.id);
        }
        this.deps.record(spec.id, event);
      },
    );
    if (this.generations.get(spec.id) !== generation) throw new Error('会话在启动时已退出');
    this.live.set(spec.id, session);
    return session;
  }

  private fail(row: EffectRow, message: string, reason?: string, writing = false): void {
    const { threadId, effect } = row;
    const rejected = writing && waitingForWrite(this.deps.store, row);
    const released = (!writing || rejected) && this.scheduler?.release(threadId, row.id);
    const failed: EventPayload[] = [];
    let state: { state: ThreadState; reason: string | null } | undefined;
    if (rejected) {
      failed.push({ type: 'error', message });
      state = { state: 'failed', reason: 'delivery-rejected' };
    } else if (!writing && (effect.type === 'send' || effect.type === 'respond' || effect.type === 'startTerminal')) {
      // inbox.resolved 只证明本机记录了决定。驱动抛错时不能声称它已收到，也不能重新审批。
      failed.push(effect.type === 'respond'
        ? { type: 'error', message: '无法确认智能体是否收到答复，请核对原会话。', responseUnconfirmed: true }
        : { type: 'error', message });
      // 会话起不来，或工作区没准备好，是线程真的坏了。
      if (released || !this.live.has(threadId)) state = { state: 'failed', reason: reason ?? 'spawn-failed' };
    }
    failed.push(...deliveryEvents(effect, { state: 'failed', detail: message }));
    this.deps.commit(threadId, failed, state, { id: row.id, status: 'failed', lastError: message });
    if (released) this.pump();
  }

  private require(session: ProviderSession | null): ProviderSession {
    if (session === null) throw new Error('会话刚好结束，这条指令没有送达');
    return session;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
