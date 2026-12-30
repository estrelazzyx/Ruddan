/**
 * 一个线程上的 codex 会话：把 JSON-RPC 消息翻译成提供方事件，把操作翻译成 JSON-RPC 消息。
 * 不碰进程，可以拿手写的消息序列直接测。
 *
 * 一次会话只管 Ruddan 的这一个线程：握手后建一个 codex 线程（或续接上一次的），之后一轮一轮地跑。
 * codex 自己的子智能体跑在别的 codex 线程上，它们的活动与审批请求会顺着同一个进程送到这里。
 */
import type { DeliveryReceipt, ProviderEvent, ProviderSession } from '@marina/provider-core';
import { modeOverride, ProposedPlan, readPresets, type Presets, type ModeOverride } from './plan.ts';
import {
  APPROVAL_OPTIONS,
  APPROVAL_OUTCOMES,
  METHOD_NOT_FOUND,
  ProviderRpcError,
  type ApprovalRequest,
  type ClientInfo,
  type ElicitationRequest,
  type JsonRpcId,
  type Policy,
  type RateWindow,
  type RpcRequest,
  type RpcResponse,
  type Signal,
  type UserInputRequest,
  approvalDecisionOf,
  approvalResult,
  buildApprovalResult,
  buildElicitationResult,
  buildInitialize,
  buildInitialized,
  buildLastTurn,
  buildRpcError,
  buildThreadResume,
  buildThreadStart,
  buildTurnInterrupt,
  buildTurnStart,
  buildUserInputResult,
  confirmsLastTurn,
  createNoticeContext,
  describeRpcError,
  elicitationContent,
  isResponse,
  notificationOf,
  parseLine,
  serverRequestOf,
  threadIdOf,
  turnIdOf,
} from './protocol.ts';

/** 往 codex 的标准输入写一行。进程包装负责接到真正的管道上。 */
export interface SessionSink {
  write(line: string): void;
}

export interface CodexSessionOptions {
  emit: (event: ProviderEvent) => void;
  sink: SessionSink;
  cwd: string;
  client: ClientInfo;
  /** 线程的运行模式对应的策略。由驱动按线程的模式定好再交进来。 */
  policy: Policy;
  model?: string | null;
  /** 续接上一次的 codex 线程时原样带回。 */
  resumeSessionId?: string | null;
  /** 回滚后续接的分支必须以此回合结束。不允许静默新建。 */
  requiredTurnId?: string;
  requireResume?: boolean;
  /** 启动阶段就走不下去（握手失败、建不了线程）时，让驱动结束进程。 */
  onGiveUp?: (reason: string) => void;
  /** 结束 codex 进程。不给就只把会话标成结束。 */
  onKill?: () => void;
}

type PendingCall =
  | { kind: 'initialize' }
  | { kind: 'modes' }
  | { kind: 'thread' }
  | { kind: 'lastTurn'; threadId: string; expected: string }
  | { kind: 'turn'; turn: TurnState }
  | { kind: 'interrupt' };

type Receipt = (receipt: DeliveryReceipt) => void;
type Prompt = { text: string; images?: { mediaType: string; data: string }[]; model?: string; effort?: string; plan?: boolean; settle?: Receipt };

interface TurnState {
  settle?: Receipt;
  plan?: ProposedPlan;
  selection?: ModeOverride;
  /** turn/start 的应答或 turn/started 到了才有。 */
  id: string | null;
  interruptWanted: boolean;
  pendingUsage: Array<{ turnId: string; event: Extract<ProviderEvent, { type: 'usage' }> }>;
}

type PendingAsk =
  | { kind: 'approval'; request: ApprovalRequest }
  | { kind: 'userInput'; request: UserInputRequest; index: number; answers: Record<string, { answers: string[] }> }
  | { kind: 'elicitation'; request: ElicitationRequest };

/** 同一个进程里一个 Ruddan 线程。 */
export class CodexSession implements ProviderSession {
  private readonly options: CodexSessionOptions;
  /** 翻译通知要用的上下文：流过的消息、见过的文件修改、见过的子智能体。 */
  private readonly context = createNoticeContext();
  private readonly pending = new Map<number, PendingCall>();
  /** 等着人答复的请求，键是交给 Ruddan 的请求标识。 */
  private readonly asks = new Map<string, PendingAsk>();
  /**
   * 回合结束时已经作废、codex 还没正式了结的请求。等 serverRequest/resolved 到了再告诉 Ruddan 撤回待办：
   * 这条通知是协议里的真实信号，回合一结束就撤是推测。
   */
  private retired: { key: string; rawId: JsonRpcId }[] = [];
  /** 还没发出去的提示。握手完成前、或者上一轮还在跑时排在这里。 */
  private readonly queue: Prompt[] = [];
  private readonly finishedTurns = new Set<string>();
  private startupError: string | null = null;
  private readonly rateLimits: { primary: RateWindow | null; secondary: RateWindow | null } = { primary: null, secondary: null };
  private nextId = 1;
  private phase: 'idle' | 'handshaking' | 'ready' | 'ended' = 'idle';
  private threadId: string | null = null;
  private threadModel: string | null = null;
  private activeModel: string | null = null;
  private threadEffort: string | null = null;
  private presets?: Presets;
  private planActive = false;
  private probing?: NodeJS.Timeout;
  /** 已经试过续接；已经发过新建。两个一起决定建线程失败时还能不能退一步。 */
  private resumeTried = false;
  private started = false;
  private turn: TurnState | null = null;
  private rateLimitedReported = false;
  private strayLines = 0;
  private killRequested = false;
  private aliveFlag = true;
  /** codex 自己报的版本（握手应答里的 userAgent）。 */
  serverUserAgent: string | null = null;

  constructor(options: CodexSessionOptions) {
    this.options = options;
  }

  get alive(): boolean {
    return this.aliveFlag;
  }

  /** codex 给的线程标识，续接与恢复时原样带回。 */
  get currentThreadId(): string | null {
    return this.threadId;
  }

  /** 握手完成、线程建好了。 */
  get isReady(): boolean {
    return this.phase === 'ready';
  }

  /** 进程起来之后由驱动调用：握手，再建线程或续接线程。 */
  start(): void {
    this.assertAlive();
    if (this.phase !== 'idle') return;
    this.phase = 'handshaking';
    const id = this.takeId();
    this.pending.set(id, { kind: 'initialize' });
    this.send(buildInitialize(id, this.options.client));
  }

  /**
   * 发一条消息。握手还没完成、或者上一轮还在跑时先排着：一轮进行中再发 turn/start，提示会并进正在跑的那一轮。
   * 既没有文字也没有图片的消息没有内容可发，不产生一个空回合；只带图片的要照发。
   */
  write(text: string, images: { mediaType: string; data: string }[] = [], model?: string, effort?: string, plan?: boolean): void {
    this.assertAlive();
    if (text.trim() === '' && images.length === 0) return;
    this.enqueue({ text, images, model, effort, plan });
  }

  writeWithReceipt(text: string, images: { mediaType: string; data: string }[] = [], model?: string, effort?: string, plan?: boolean): Promise<DeliveryReceipt> {
    this.assertAlive();
    if (text.trim() === '' && images.length === 0) throw new Error('空消息没有发送');
    let settle!: Receipt;
    const receipt = new Promise<DeliveryReceipt>(resolve => { settle = resolve; });
    this.enqueue({ text, images, model, effort, plan, settle });
    return receipt;
  }

  private enqueue(prompt: Prompt): void {
    if (this.killRequested || this.startupError) throw new Error('会话正在结束，这条指令没有送达');
    if (this.queue.length >= 100) throw new Error('待发送的消息已经排到 100 条，这条没有收下');
    this.queue.push(prompt);
    this.pump();
  }

  respond(requestId: string, response: { optionId: string } | { text: string }): void {
    this.assertAlive();
    const ask = this.asks.get(requestId);
    if (ask === undefined) throw new Error('这条请求已经不在了，可能随会话一起结束了');

    if (ask.kind === 'approval') {
      const request = ask.request;
      if ('optionId' in response) {
        // 先核对再销账：答错了这条请求还得留着，人可以再答一次。
        const decision = approvalDecisionOf(response.optionId);
        if (decision === null) throw new Error(`这不是处理审批的方式：${response.optionId}`);
        this.asks.delete(requestId);
        this.send(buildApprovalResult(request.rawId, approvalResult(request, decision, null)));
        return;
      }
      // 直接输入文字等价于“拒绝并给出反馈”（FR-PRM-05）。旧式的两种审批拒绝时能带上这句话；
      // 新式的拒绝带不了，那就先拒绝，再把这句话排到下一轮，反馈不丢。
      const legacy = request.style === 'legacyCommand' || request.style === 'legacyPatch';
      this.asks.delete(requestId);
      this.send(buildApprovalResult(request.rawId, approvalResult(request, 'decline', legacy ? response.text : null)));
      if (!legacy && response.text.trim() !== '') {
        const settings = this.turn?.plan && this.turn.selection?.collaborationMode.settings;
        this.queue.push({ text: response.text, ...(settings
          ? { plan: true, model: settings.model, effort: settings.reasoning_effort ?? undefined } : {}) });
      }
      return;
    }

    if (ask.kind === 'elicitation') {
      const content = elicitationContent(ask.request.question, response);
      this.asks.delete(requestId);
      this.send(buildElicitationResult(ask.request.rawId, 'accept', content));
      return;
    }

    const question = ask.request.questions[ask.index];
    if (question === undefined) {
      this.asks.delete(requestId);
      return;
    }
    ask.answers[question.id] = { answers: [answerOf(question, response)] };
    const next = ask.index + 1;
    if (next < ask.request.questions.length) {
      // 一次问了好几题：答完一题再问下一题，提问卡一次只显示一题。
      ask.index = next;
      const shown = this.askKey(ask.request, next);
      this.asks.delete(requestId);
      this.asks.set(shown, ask);
      this.emit(this.questionEvent(ask.request, next));
      return;
    }
    this.asks.delete(requestId);
    this.send(buildUserInputResult(ask.request.rawId, ask.answers));
  }

  /** 请求中断当前回合。轮的标识还没到时先记着，到了再发。 */
  interrupt(): void {
    this.assertAlive();
    if (this.turn === null) {
      if (this.queue.length > 0 && (this.phase !== 'ready' || this.probing)) this.kill();
      return;
    }
    this.turn.interruptWanted = true;
    if (this.turn.id !== null) this.sendInterrupt(this.turn.id);
  }

  resize(): void {
    // 结构化驱动没有终端窗口可调。
  }

  kill(): void {
    if (!this.aliveFlag) return;
    this.killRequested = true;
    if (this.options.onKill === undefined) this.finish({ exitCode: 0, signal: null });
    else this.options.onKill();
  }

  /** codex 发来一行。不是协议消息的行跳过；连续太多说明这个进程不是在说这个协议。 */
  handleLine(line: string): void {
    if (!this.aliveFlag || this.startupError || line.trim() === '') return;
    const message = parseLine(line);
    if (message === null) {
      this.strayLines += 1;
      if (this.strayLines > 100) this.giveUp('codex 的输出里连续 100 行不是协议消息，这个程序不像是在跑 app-server');
      return;
    }
    this.strayLines = 0;
    if (isResponse(message)) this.onResponse(message);
    else this.onRequest(message);
  }

  /** codex 进程结束了。没跑完的那一轮如实收尾，未决的请求随之作废（FR-PRV-06）。 */
  finish(exit: { exitCode: number; signal: number | null; error?: string }): void {
    if (!this.aliveFlag) return;
    clearTimeout(this.probing);
    const open = this.turn !== null;
    // 是我们要求中断或结束的：算中断，不算出错。
    const stopped = this.killRequested || this.turn?.interruptWanted === true;
    const starting = this.phase !== 'ready';
    const undelivered = this.queue.length;
    this.turn?.settle?.({ state: 'unconfirmed', detail: 'Codex 在确认接收前退出，请先核对对话再决定是否重发。' });
    for (const prompt of this.queue) {
      prompt.settle?.({ state: 'failed', detail: this.startupError ?? 'Codex 会话已退出，排队的消息没有发送。' });
    }
    this.turn = null;
    this.pending.clear();
    this.asks.clear();
    // 进程都没了，Ruddan 自己会把这些待办收掉，不用再一条条报。
    this.retired = [];
    this.queue.length = 0;
    this.phase = 'ended';
    this.aliveFlag = false;
    if (open) {
      if (stopped) this.emit({ type: 'turn.ended', reason: 'interrupted' });
      else this.emit({ type: 'turn.ended', reason: 'error', message: exit.error ?? 'codex 进程在回合结束前退出了' });
    } else if (starting && !this.killRequested) {
      // 还没握上手就退了：原因要让人看见，不然线程只是悄悄回到空闲。
      const queued = undelivered > 0 ? `；排队的 ${undelivered} 条消息没有送达` : '';
      this.emit({ type: 'turn.ended', reason: 'error', message: `${exit.error ?? 'codex 在完成握手、建好线程之前就退出了'}${queued}` });
    } else if (undelivered > 0 && !this.killRequested) {
      this.emit({ type: 'turn.ended', reason: 'error', message: `codex 进程退出了，排队的 ${undelivered} 条消息没有送达` });
    }
    this.emit({ type: 'exited', exitCode: exit.exitCode, signal: exit.signal });
  }

  private onResponse(message: RpcResponse): void {
    if (typeof message.id !== 'number') return;
    const call = this.pending.get(message.id);
    if (call === undefined) return;
    this.pending.delete(message.id);

    if (call.kind === 'modes') {
      clearTimeout(this.probing);
      this.probing = undefined;
      const presets = message.error === undefined && readPresets(message.result);
      if (!presets) {
        this.giveUp('当前 Codex 未确认同时支持计划与普通模式，消息没有发送。请检查程序版本。');
        return;
      }
      this.presets = presets;
      this.pump();
      return;
    }

    if (call.kind === 'initialize') {
      if (message.error !== undefined) {
        this.giveUp(describeRpcError('initialize', message.error));
        return;
      }
      this.serverUserAgent = userAgentOf(message.result);
      this.send(buildInitialized());
      this.openThread();
      return;
    }

    if (call.kind === 'lastTurn') {
      if (message.error !== undefined || !confirmsLastTurn(message.result, call.expected)) {
        this.giveUp('回滚后的 Codex 对话与检查点不一致。请重新选择检查点，消息没有发送。');
        return;
      }
      this.finishedTurns.add(call.expected);
      this.onThreadReady(call.threadId);
      return;
    }

    if (call.kind === 'thread') {
      const expected = this.options.requiredTurnId;
      const threadId = threadIdOf(message.result);
      if ((expected || this.options.requireResume) &&
          (message.error !== undefined || !threadId || threadId !== this.options.resumeSessionId)) {
        this.giveUp(expected ? '无法续接回滚后的 Codex 对话。请检查原生会话是否还在，消息没有发送。'
          : '原生对话无法续接，消息没有发送。请在切换智能体时选择转移文字。');
        return;
      }
      if (message.error !== undefined) {
        if (this.resumeTried && !this.started) {
          // 续接失败不装作没事：如实说，再开一个新线程。这不是出错，是一句提示。
          this.emit({
            type: 'notice',
            message: `${describeRpcError('thread/resume', message.error)}；改为新线程，之前的对话不在这一轮里`,
          });
          this.openThread();
          return;
        }
        this.giveUp(describeRpcError('thread/start', message.error));
        return;
      }
      const result = message.result as { model?: unknown; thread?: { model?: unknown };
        reasoningEffort?: unknown; collaborationMode?: { mode?: unknown } } | null;
      const model = result?.model ?? result?.thread?.model ?? this.options.model;
      if (typeof model === 'string') this.threadModel = this.activeModel = model;
      this.planActive = result?.collaborationMode?.mode === 'plan';
      if (!this.planActive && typeof result?.reasoningEffort === 'string') this.threadEffort = result.reasoningEffort;
      if (expected && threadId) {
        const id = this.takeId();
        this.pending.set(id, { kind: 'lastTurn', threadId, expected });
        this.send(buildLastTurn(id, threadId));
      } else this.onThreadReady(threadId);
      return;
    }

    if (call.kind === 'turn') {
      // 这一轮可能已经结束了（turn/completed 先到）。只认现在这一轮。
      if (this.turn !== call.turn) return;
      if (message.error !== undefined) {
        const detail = describeRpcError('turn/start', message.error);
        call.turn.settle?.({ state: 'failed', detail });
        // 已请求模式切换却没有收到接受信号，下一次普通发送须显式核对并还原。
        if (call.turn.selection) this.planActive = true;
        this.endTurn('error', detail);
        return;
      }
      const id = turnIdOf(message.result);
      if (id !== null && call.turn.id === null) this.bindTurn(call.turn, id);
    }
  }

  private onRequest(message: RpcRequest): void {
    if (message.id === undefined) {
      this.onNotification(message.method, message.params);
      return;
    }
    const request = serverRequestOf(message, this.context);
    const agentName = this.agentNameOf(request.threadId);
    switch (request.kind) {
      case 'approval': {
        if (this.asks.has(request.requestId)) return;
        this.asks.set(request.requestId, { kind: 'approval', request });
        this.emit({
          type: 'permission.request',
          requestId: request.requestId,
          summary: agentName === null ? request.summary : `${agentName}：${request.summary}`,
          options: APPROVAL_OPTIONS.map((option) => ({ ...option })),
          kind: request.category,
          agentName,
          detail: { command: request.command, paths: request.paths },
          optionOutcomes: { ...APPROVAL_OUTCOMES },
        });
        return;
      }
      case 'userInput': {
        const key = this.askKey(request, 0);
        if (this.asks.has(key)) return;
        this.asks.set(key, { kind: 'userInput', request, index: 0, answers: {} });
        this.emit(this.questionEvent(request, 0));
        return;
      }
      case 'elicitation': {
        if (this.asks.has(request.requestId)) return;
        this.asks.set(request.requestId, { kind: 'elicitation', request });
        this.emit({
          type: 'question',
          requestId: request.requestId,
          text: agentName === null ? request.text : `${agentName}：${request.text}`,
          options: request.question.mode === 'choice' ? request.question.options : null,
        });
        return;
      }
      case 'unsupported': {
        // 认不出或做不到的请求如实回绝，不伪造应答（DP-3）。codex 等着应答，不能不理。
        this.send(buildRpcError(request.rawId, METHOD_NOT_FOUND, 'Ruddan 不支持这个请求'));
        this.emit({ type: 'error', message: request.message });
      }
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (this.turn?.plan && (method === 'item/completed' || method === 'turn/completed') &&
        ownerThreadOf(params) === this.threadId) {
      for (const text of this.turn.plan.observe(method, params, this.turn.id)) this.emit({ type: 'text.delta', text, plan: true });
    }
    // 翻译条目时会更新调用、子任务与增量的缓存。先隔离其他线程的条目。
    if (method.startsWith('item/')) {
      const owner = ownerThreadOf(params);
      if (owner !== null && owner !== this.threadId) return;
    }
    const signal = notificationOf(method, params, this.context);
    if (signal.kind === 'ignore') return;
    if ((signal.kind === 'turn-started' || signal.kind === 'turn-ended') && this.finishedTurns.has(signal.turnId)) return;

    if (signal.kind === 'thread-started') {
      if (this.threadId === null) this.threadId = signal.threadId;
      return;
    }
    if (signal.kind === 'turn-started') {
      // 子智能体自己的线程上也有回合，只认我们这个线程的。
      if (signal.threadId !== this.threadId || this.turn === null || this.turn.id !== null) return;
      this.bindTurn(this.turn, signal.turnId);
      return;
    }
    if (signal.kind === 'turn-ended') {
      if (signal.threadId !== this.threadId || this.turn === null) return;
      if (this.turn.id !== null && signal.turnId !== this.turn.id) return;
      if (this.turn.id === null) this.bindTurn(this.turn, signal.turnId, true);
      if (signal.limited) this.reportRateLimited();
      if (signal.status === 'completed') this.endTurn('completed', undefined, signal.turnId);
      else if (signal.status === 'interrupted') this.endTurn('interrupted', undefined, signal.turnId);
      else this.endTurn('error', signal.error ?? '这一轮失败了，codex 没有说明原因', signal.turnId);
      return;
    }
    if (signal.kind === 'error') {
      if (signal.threadId !== null && signal.threadId !== this.threadId) return;
      if (signal.willRetry) {
        // codex 自己会重试。是额度或限流就如实报一次（FR-PRV-07），同一轮里不重复报。
        if (signal.limited) this.reportRateLimited();
        return;
      }
      // 这一轮还没结束：失败的话 turn/completed 会带着同一条错误来，不在那里重复报。
      if (this.turn !== null) return;
      this.emit({ type: 'error', message: signal.message });
      return;
    }
    if (signal.kind === 'request-resolved') {
      // codex 自己了结了这条请求（比如那一轮被中断）。它不再等答复：待办撤回，人再来答也不该送出去。
      // 一次问了多题的请求是逐题交给 Ruddan 的，每一张还挂着的卡都要撤。
      for (const [key, ask] of this.asks) {
        if (String(ask.request.rawId) !== signal.requestId) continue;
        this.asks.delete(key);
        this.emit({ type: 'request.cancelled', requestId: key });
      }
      this.retired = this.retired.filter((entry) => {
        if (String(entry.rawId) !== signal.requestId) return true;
        this.emit({ type: 'request.cancelled', requestId: entry.key });
        return false;
      });
      return;
    }
    if (signal.kind === 'rate-limits') {
      this.rateLimits.primary = signal.primary;
      this.rateLimits.secondary = signal.secondary;
      this.emit({ type: 'usage.limits', primary: signal.primary, secondary: signal.secondary });
      return;
    }
    // 条目、文本增量、用量：子智能体线程上的不混进这个线程的记录。
    const owner = ownerThreadOf(params);
    if (owner !== null && owner !== this.threadId) return;
    for (const event of signal.events) {
      if (event.type === 'usage') {
        // thread/resume 会在新 turn/start 的响应前重发上一轮用量。只认确实属于这一轮的回合标识。
        const turnId = (params as { turnId?: unknown } | null)?.turnId;
        if (typeof turnId === 'string' && turnId) {
          if (!this.turn) continue;
          if (this.turn.id === null) {
            if (this.turn.pendingUsage.length < 64) this.turn.pendingUsage.push({ turnId, event });
            continue;
          }
          if (this.turn.id !== turnId) continue;
        }
      }
      this.emit(event.type === 'usage' && this.activeModel ? { ...event, model: this.activeModel } : event);
    }
  }

  /** 建线程：有上一次的标识就先试着续接，续接过了或没有就新建。 */
  private openThread(): void {
    const id = this.takeId();
    this.pending.set(id, { kind: 'thread' });
    const { cwd, policy, model } = this.options;
    const resume = this.options.resumeSessionId ?? null;
    if ((this.options.requiredTurnId || this.options.requireResume) && !resume) {
      this.giveUp('缺少要续接的 Codex 会话标识，消息没有发送。');
      return;
    }
    if (resume !== null && !this.resumeTried) {
      this.resumeTried = true;
      this.send(buildThreadResume(id, resume, cwd, policy, model));
      return;
    }
    this.started = true;
    this.send(buildThreadStart(id, cwd, policy, model));
  }

  private onThreadReady(threadId: string | null): void {
    if (threadId !== null) this.threadId = threadId;
    if (this.threadId === null) {
      this.giveUp('codex 没有给出线程标识，这个会话用不了');
      return;
    }
    this.phase = 'ready';
    this.emit({ type: 'session.ready', sessionId: this.threadId });
    this.pump();
  }

  private bindTurn(turn: TurnState, id: string, ended = false): void {
    turn.id = id;
    this.planActive = !!turn.plan;
    for (const text of turn.plan?.bind(id) ?? []) this.emit({ type: 'text.delta', text, plan: true });
    turn.settle?.({ state: 'sent', detail: null });
    turn.settle = undefined;
    for (const { turnId, event } of turn.pendingUsage.splice(0)) {
      if (turnId === id) this.emit(this.activeModel ? { ...event, model: this.activeModel } : event);
    }
    if (!ended && turn.interruptWanted) this.sendInterrupt(id);
  }

  private startTurn({ text, images, model, effort, settle, plan }: Prompt, selection?: ModeOverride): void {
    this.activeModel = selection?.collaborationMode.settings.model ?? model ?? this.threadModel;
    const turn: TurnState = { id: null, interruptWanted: false, pendingUsage: [], settle, selection,
      ...(plan ? { plan: new ProposedPlan() } : {}) };
    this.turn = turn;
    this.rateLimitedReported = false;
    const id = this.takeId();
    this.pending.set(id, { kind: 'turn', turn });
    this.send(buildTurnStart(id, this.threadId ?? '', text, images, model, effort, selection));
  }

  private endTurn(reason: 'completed' | 'interrupted' | 'error', message?: string, providerTurnId?: string): void {
    if (this.turn === null) return;
    // 计划失败或切回普通模式时中断，不能顺带把后面的消息当成已获准执行。
    if (reason !== 'completed' && this.turn.selection) {
      const detail = '上一轮工作模式切换或执行未完成，排队的消息没有发送。';
      for (const prompt of this.queue.splice(0)) prompt.settle?.({ state: 'failed', detail });
    }
    if (providerTurnId) {
      this.finishedTurns.add(providerTurnId);
      if (this.finishedTurns.size > 64) this.finishedTurns.delete(this.finishedTurns.values().next().value!);
    }
    this.turn = null;
    // 这一轮里挂着没人答的请求，codex 会自己了结（随后有 serverRequest/resolved）。这里先记下，
    // 从那一刻起人再答也不送；那条通知到了再请 Ruddan 撤回待办。
    for (const [key, ask] of this.asks) this.retired.push({ key, rawId: ask.request.rawId });
    this.asks.clear();
    // 通知万一一直不来，这份名单也不能无限长；请求标识在一个进程里不重复，旧的丢了也不会撤错。
    if (this.retired.length > 500) this.retired.splice(0, this.retired.length - 500);
    this.emit({ type: 'turn.ended', reason, ...(providerTurnId ? { providerTurnId } : {}),
      ...(reason === 'error' ? { message: message ?? '这一轮出错了' } : {}) });
    this.pump();
  }

  private pump(): void {
    if (this.phase !== 'ready' || this.turn !== null || this.killRequested || this.probing || this.startupError) return;
    const next = this.queue[0];
    if (!next) return;
    let selection: ModeOverride | undefined;
    if (next.plan || this.planActive) {
      if (!this.presets) {
        const id = this.takeId();
        this.pending.set(id, { kind: 'modes' });
        this.probing = setTimeout(() => this.giveUp('Codex 未及时确认计划模式，消息没有发送。'), 10_000).unref();
        this.send(JSON.stringify({ id, method: 'collaborationMode/list', params: {} }) + '\n');
        return;
      }
      const preset = next.plan ? this.presets.plan : this.presets.default;
      const effort = next.effort ?? (next.model && next.model !== this.threadModel ? null : this.threadEffort);
      selection = modeOverride(!!next.plan, preset, next.model ?? this.threadModel, effort, this.options.policy) ?? undefined;
      if (!selection) {
        this.giveUp('Codex 没有提供可用模型，消息没有发送。请先选择模型。');
        return;
      }
    }
    this.queue.shift();
    this.startTurn(next, selection);
  }

  private sendInterrupt(turnId: string): void {
    const id = this.takeId();
    this.pending.set(id, { kind: 'interrupt' });
    this.send(buildTurnInterrupt(id, this.threadId ?? '', turnId));
  }

  private reportRateLimited(): void {
    if (this.rateLimitedReported) return;
    this.rateLimitedReported = true;
    // 用满了的那一扇窗口的重置时间；都没用满就不知道，不猜。
    const { primary, secondary } = this.rateLimits;
    const hit = primary !== null && primary.usedPercent >= 100 ? primary : secondary !== null && secondary.usedPercent >= 100 ? secondary : null;
    this.emit({ type: 'rateLimited', resetAt: hit?.resetsAt ?? null });
  }

  /** 请求来自子智能体的线程时，带上它的名字（FR-PRM-04）。 */
  private agentNameOf(threadId: string | null): string | null {
    if (threadId === null || threadId === this.threadId) return null;
    return this.context.subagents.get(threadId) ?? '子智能体';
  }

  private askKey(request: UserInputRequest, index: number): string {
    return index === 0 ? request.requestId : `${request.requestId}#${index + 1}`;
  }

  private questionEvent(request: UserInputRequest, index: number): ProviderEvent {
    const question = request.questions[index];
    const agentName = this.agentNameOf(request.threadId);
    const body = question?.text ?? '';
    return {
      type: 'question',
      requestId: this.askKey(request, index),
      text: agentName === null ? body : `${agentName}：${body}`,
      options: question?.options ?? null,
    };
  }

  private giveUp(reason: string): void {
    if (!this.aliveFlag || this.startupError) return;
    this.startupError = reason;
    for (const prompt of this.queue) prompt.settle?.({ state: 'failed', detail: reason });
    this.emit({ type: 'error', message: reason });
    if (this.options.onGiveUp !== undefined) this.options.onGiveUp(reason);
    else this.finish({ exitCode: 1, signal: null, error: reason });
  }

  private takeId(): number {
    const id = this.nextId;
    this.nextId += 1;
    return id;
  }

  private send(line: string): void {
    this.options.sink.write(line);
  }

  private emit(event: ProviderEvent): void {
    this.options.emit(event);
  }

  private assertAlive(): void {
    if (!this.aliveFlag) throw new Error('会话已经结束，这条指令没有送达');
  }
}

/** 自由输入原样交还；选项式的问题答的是选项的名字。 */
function answerOf(question: UserInputRequest['questions'][number], response: { optionId: string } | { text: string }): string {
  if ('text' in response) return response.text;
  if (question.options === null) throw new Error('这个问题要直接写一句答复');
  const picked = question.options.find((option) => option.id === response.optionId);
  if (picked === undefined) throw new Error(`这个选项不在问题里：${response.optionId}`);
  return picked.id;
}

const userAgentOf = (result: unknown): string | null => {
  const value = (result as { userAgent?: unknown } | null)?.userAgent;
  return typeof value === 'string' && value !== '' ? value : null;
};

/** 通知属于哪个线程：条目、回合、错误、用量都带 threadId；线程自己启动的通知带的是 thread.id。 */
const ownerThreadOf = (params: unknown): string | null => {
  const body = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
  const direct = body.threadId;
  if (typeof direct === 'string') return direct;
  const thread = typeof body.thread === 'object' && body.thread !== null ? (body.thread as Record<string, unknown>) : null;
  return typeof thread?.id === 'string' ? thread.id : null;
};
