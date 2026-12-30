import { claudeEffortLevels } from '@marina/contracts';
import type { DeliveryReceipt, ProviderEvent, ProviderSession, StartSessionInput } from '@marina/provider-core';
import { PartialText } from './partials.ts';
import {
  answeredInput,
  assistantEvents,
  backgroundDelta,
  backgroundSnapshot,
  buildAllowResponse,
  buildDenyResponse,
  buildInterruptRequest,
  buildEffortRequest,
  buildModeRequest,
  buildUnsupportedResponse,
  buildUserMessage,
  confirmedMode,
  describeResultError,
  isRateLimitFrame,
  parseFrame,
  permissionAskOf,
  permissionMeta,
  questionOf,
  retryNotice,
  summarizeToolUse,
  toolResultEvents,
  resultUsage,
  type BackgroundTask,
  type InboundFrame,
  type PermissionAsk,
  type TurnMode,
} from './protocol.ts';

/** 往提供方的标准输入写一行。进程包装负责接到真正的管道上。 */
export interface SessionSink {
  write(line: string): void;
}

export interface ClaudeSessionOptions {
  partialMessages?: boolean;
  mode?: StartSessionInput['mode'];
  model?: string | null;
  emit: (event: ProviderEvent) => void;
  sink: SessionSink;
  /** 结束提供方进程。不给就只把会话标成结束。 */
  onKill?: () => void;
  /** 这个版本的命令行不认中断请求：退回给进程发中断信号。 */
  onInterruptUnsupported?: () => void;
}

interface PendingAsk {
  ask: PermissionAsk;
  kind: 'permission' | 'question';
}

interface Prompt {
  line: string;
  plan: boolean;
  effort?: string;
  settle?: (receipt: DeliveryReceipt) => void;
}

/** 审批卡上的两个选项。标识是这个驱动自己的说法；提供方只认“允许”和“拒绝”两种行为。 */
export const PERMISSION_OPTIONS: readonly { id: string; label: string }[] = [
  { id: 'allow', label: '允许' },
  { id: 'deny', label: '拒绝' },
];

/** 每个选项是放行还是拒绝。给了它，上层才知道哪个选项算放行；没给的请求不会被自动放行。 */
export const OPTION_OUTCOMES: Readonly<Record<string, 'allow' | 'deny'>> = { allow: 'allow', deny: 'deny' };

/**
 * 一个线程上的 Claude Code 会话：把协议帧翻译成提供方事件，把操作翻译成协议帧。
 * 不碰进程，所以可以拿真实录制的帧直接测。
 */
export class ClaudeSession implements ProviderSession {
  private readonly partial = new PartialText();
  private readonly options: ClaudeSessionOptions;
  private readonly asks = new Map<string, PendingAsk>();
  /** 已开始、还没结束的后台任务。靠它保证每个任务只报一次开始、一次结束。 */
  private readonly background = new Map<string, string>();
  /** 发出去、还没等到结果的消息数。 */
  private openTurns = 0;
  /** 普通消息沿用 CLI 自己的队列。需要切换模式的消息先留在本地，等待上一轮结束和明确回执。 */
  private readonly pending = new Array<Prompt>();
  private switching?: { id: string; timer: NodeJS.Timeout } & (
    { kind: 'mode'; mode: TurnMode } | { kind: 'effort'; level?: string; previous: string | null | undefined }
  );
  // undefined 是未覆盖的默认值。null 表示上次切换被打断，不能依赖旧值。
  private appliedEffort: string | null | undefined;
  private mustRestore = false;
  private activeModel?: string;
  private readonly results = new Set<string>();
  private interruptRequested = false;
  private interruptRequestId: string | null = null;
  private killRequested = false;
  private rateLimitReported = false;
  private counter = 0;
  private aliveFlag = true;
  sessionId: string | null = null;

  constructor(options: ClaudeSessionOptions) {
    this.options = options;
  }

  get alive(): boolean {
    return this.aliveFlag;
  }

  write(text: string, images?: { mediaType: string; data: string }[], model?: string, effort?: string, plan = false): void {
    this.enqueue({ line: buildUserMessage(text, images), effort, plan }, model);
  }

  writeWithReceipt(text: string, images?: { mediaType: string; data: string }[], model?: string, effort?: string,
    plan = false): Promise<DeliveryReceipt> {
    let settle!: NonNullable<Prompt['settle']>;
    const receipt = new Promise<DeliveryReceipt>(resolve => { settle = resolve; });
    this.enqueue({ line: buildUserMessage(text, images), effort, plan, settle }, model);
    return receipt;
  }

  private enqueue(prompt: Prompt, model?: string): void {
    this.assertAlive();
    if (model && model !== this.options.model) throw new Error('Claude 需要用新模型重新启动会话，消息没有发送');
    if (prompt.effort !== undefined && !claudeEffortLevels(this.options.model).includes(prompt.effort)) {
      throw new Error('当前 Claude 模型不支持此推理强度，消息没有发送');
    }
    if (prompt.plan && this.options.mode === 'fullAccess') {
      throw new Error('Claude 计划需要人工审批，请先将完全访问切回监督模式');
    }
    if (this.pending.length >= 100) throw new Error('待发送的消息已经排到 100 条，这条没有收下');
    this.pending.push(prompt);
    this.pump();
  }

  private pump(): void {
    while (this.alive && !this.killRequested && !this.switching && this.pending.length) {
      const prompt = this.pending[0]!;
      if (prompt.effort !== this.appliedEffort) {
        if (this.openTurns > 0) return;
        const id = `ruddan-effort-${++this.counter}`;
        const timer = setTimeout(() => {
          if (this.switching?.id === id) this.failMode('Claude 确认推理强度超时，消息没有发送');
        }, 10_000).unref();
        this.switching = { id, kind: 'effort', level: prompt.effort, previous: this.appliedEffort, timer };
        this.appliedEffort = null;
        try {
          this.send(buildEffortRequest(id, prompt.effort));
        } catch {
          this.failMode('无法向 Claude 确认推理强度，消息没有发送');
        }
        return;
      }
      if (prompt.plan || this.mustRestore) {
        if (this.openTurns > 0) return;
        const mode = prompt.plan ? 'plan' : this.options.mode === 'autoAcceptEdits' ? 'acceptEdits' : 'default';
        const id = `marina-mode-${++this.counter}`;
        // 中断或回执丢失也可能已切换。下一次普通发送必须先核实已经恢复。
        this.mustRestore = true;
        const timer = setTimeout(() => {
          if (this.switching?.id === id) this.failMode('Claude 确认工作模式超时，消息没有发送');
        }, 10_000).unref();
        this.switching = { id, kind: 'mode', mode, timer };
        try {
          this.send(buildModeRequest(id, mode));
        } catch {
          this.failMode('无法向 Claude 确认工作模式，消息没有发送');
        }
        return;
      }
      this.deliver();
    }
  }

  private deliver(): void {
    const prompt = this.pending.shift()!;
    this.openTurns += 1;
    this.rateLimitReported = false;
    try {
      this.send(prompt.line);
      prompt.settle?.({ state: 'sent', detail: null });
    } catch {
      this.openTurns -= 1;
      const message = '无法确认 Claude 是否收到消息，请核对会话后再试';
      prompt.settle?.({ state: 'unconfirmed', detail: message });
      this.failMode(message);
    }
  }

  private cancelPending(detail: string): void {
    clearTimeout(this.switching?.timer);
    this.switching = undefined;
    for (const prompt of this.pending.splice(0)) prompt.settle?.({ state: 'failed', detail });
  }

  private failMode(message: string): void {
    this.cancelPending(message);
    this.emit({ type: 'turn.ended', reason: 'error', message });
  }

  respond(requestId: string, response: { optionId: string } | { text: string }): void {
    this.assertAlive();
    const pending = this.asks.get(requestId);
    if (pending === undefined) throw new Error('这条请求已经不在了，可能随会话一起结束了');

    if ('text' in response) {
      // 审批未决时直接输入文字，等价于“拒绝并给出反馈”，反馈原样交给智能体（FR-PRM-05）。
      this.send(buildDenyResponse(requestId, response.text));
    } else if (pending.kind === 'question') {
      const question = questionOf(pending.ask);
      if (question === null || !question.options.some((option) => option.id === response.optionId)) {
        throw new Error(`这个选项不在问题里：${response.optionId}`);
      }
      this.send(buildAllowResponse(requestId, answeredInput(pending.ask, response.optionId)));
    } else if (response.optionId === 'allow') {
      this.send(buildAllowResponse(requestId));
    } else if (response.optionId === 'deny') {
      this.send(buildDenyResponse(requestId, '用户拒绝了这次操作'));
    } else {
      throw new Error(`不认识的处理方式：${response.optionId}`);
    }
    this.asks.delete(requestId);
  }

  /**
   * 请求中断当前回合。近似：中断请求的形状没有录到样本。
   * 命令行不认这种请求时会回一个错误，那时由进程包装退回给进程发中断信号。
   */
  interrupt(): void {
    this.assertAlive();
    if (this.pending.length) {
      this.cancelPending('已中断，消息没有发送');
      if (!this.openTurns) this.emit({ type: 'turn.ended', reason: 'interrupted' });
    }
    if (this.openTurns === 0) return;
    this.interruptRequested = true;
    this.counter += 1;
    this.interruptRequestId = `marina-interrupt-${this.counter}`;
    this.send(buildInterruptRequest(this.interruptRequestId));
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

  /** 提供方发来一行。不是 JSON 的行直接忽略。 */
  handleLine(line: string): void {
    if (!this.aliveFlag) return;
    const frame = parseFrame(line);
    if (frame === null) return;
    this.handleFrame(frame);
  }

  handleFrame(frame: InboundFrame): void {
    if (!this.aliveFlag) return;
    switch (frame.type) {
      case 'system':
        this.onSystem(frame);
        break;
      case 'assistant':
        if (!frame.parent_tool_use_id && typeof frame.message?.model === 'string') this.activeModel = frame.message.model;
        for (const event of assistantEvents(frame)) {
          if (event.type !== 'text.delta' || !this.options.partialMessages) this.emit(event);
          else {
            const text = this.partial.remaining(frame, event.text);
            if (text) this.emit({ type: 'text.delta', text });
          }
        }
        break;
      case 'stream_event': {
        if (!this.options.partialMessages) break;
        const text = this.partial.take(frame);
        if (text) this.emit({ type: 'text.delta', text });
        break;
      }
      case 'user':
        for (const event of toolResultEvents(frame)) this.emit(event);
        break;
      case 'result':
        this.partial.clear();
        this.onResult(frame);
        break;
      case 'control_request':
        this.onControlRequest(frame);
        break;
      case 'control_response':
        this.onControlResponse(frame);
        break;
      default:
        // 未识别的帧不向上转发。
        break;
    }
  }

  /** 提供方进程结束了。没等到结果的消息如实报错，未决的请求随之作废（FR-PRV-06）。 */
  finish(exit: { exitCode: number; signal: number | null; error?: string }): void {
    if (!this.aliveFlag) return;
    const undelivered = this.openTurns + this.pending.length;
    this.cancelPending('Claude 会话已经结束，消息没有发送');
    this.openTurns = 0;
    this.asks.clear();
    this.background.clear();
    this.aliveFlag = false;
    if (undelivered > 0) {
      if (this.interruptRequested || this.killRequested) {
        // 是我们要求中断或结束的：算中断，不算出错。
        this.emit({ type: 'turn.ended', reason: 'interrupted' });
      } else {
        this.emit({ type: 'turn.ended', reason: 'error', message: exit.error ?? '提供方进程在回合结束前退出了' });
      }
    }
    this.emit({ type: 'exited', exitCode: exit.exitCode, signal: exit.signal });
  }

  private onSystem(frame: InboundFrame): void {
    if (frame.subtype === 'init') {
      if (typeof frame.model === 'string') this.activeModel = frame.model;
      const sessionId = frame.session_id;
      if (typeof sessionId === 'string' && sessionId !== '') {
        this.sessionId = sessionId;
        this.emit({ type: 'session.ready', sessionId });
      }
      return;
    }

    const snapshot = backgroundSnapshot(frame);
    if (snapshot !== null) {
      this.reconcileBackground(snapshot);
      return;
    }
    const delta = backgroundDelta(frame);
    if (delta.change === 'started') {
      this.trackBackground(delta);
      return;
    }
    if (delta.change === 'ended') {
      this.untrackBackground(delta.taskId, delta.outcome);
      return;
    }

    if (frame.subtype !== 'api_retry' || this.openTurns === 0) return;

    // 额度或限流：提供方自己会重试，同一个回合里只报一次（FR-PRV-07）。
    if (isRateLimitFrame(frame)) {
      if (!this.rateLimitReported) {
        this.rateLimitReported = true;
        this.emit({ type: 'rateLimited', resetAt: null });
      }
      return;
    }
    // 别的出错重试不是错误：这一轮还没结束，提示一句它自己会接着试。
    this.emit({ type: 'notice', message: retryNotice(frame) });
  }

  /** 提供方报了当前全部后台任务：多的算开始，少的算结束。恢复会话之后也靠它知道有哪些任务还在跑。 */
  private reconcileBackground(snapshot: BackgroundTask[]): void {
    const listed = new Set(snapshot.map((task) => task.taskId));
    for (const taskId of [...this.background.keys()]) {
      if (!listed.has(taskId)) this.untrackBackground(taskId, 'unconfirmed');
    }
    for (const task of snapshot) this.trackBackground(task);
  }

  private trackBackground({ taskId, name, nativeAgent }: BackgroundTask): void {
    if (this.background.has(taskId)) return;
    this.background.set(taskId, name);
    this.emit({ type: 'background.started', taskId, name, ...(nativeAgent && { nativeAgent }) });
  }

  private untrackBackground(taskId: string, outcome?: Extract<ProviderEvent, { type: 'background.ended' }>['outcome']): void {
    if (!this.background.delete(taskId)) return;
    this.emit({ type: 'background.ended', taskId, ...(outcome && { outcome }) });
  }

  private onResult(frame: InboundFrame): void {
    if (typeof frame.uuid === 'string' && frame.uuid && frame.uuid.length <= 128) {
      if (this.results.has(frame.uuid)) return;
      this.results.add(frame.uuid);
      if (this.results.size > 2048) this.results.delete(this.results.values().next().value!);
    }
    for (const usage of resultUsage(frame, this.activeModel)) this.emit(usage);

    // 录制样本里，被中断的回合带 terminal_reason "aborted_streaming"。
    const aborted = typeof frame.terminal_reason === 'string' && frame.terminal_reason.startsWith('abort');
    const event: ProviderEvent =
      frame.is_error !== true && frame.subtype === 'success'
        ? { type: 'turn.ended', reason: 'completed' }
        : this.interruptRequested || aborted
          ? { type: 'turn.ended', reason: 'interrupted' }
          : { type: 'turn.ended', reason: 'error', message: describeResultError(frame) };

    if (this.openTurns > 0) this.openTurns -= 1;
    this.interruptRequested = false;
    this.interruptRequestId = null;
    this.withdrawAsks();
    this.emit(event);
    this.pump();
  }

  /**
   * 回合结束了，还挂着没人答复的请求（被打断的回合就是这种）：提供方不会再读它们的答复。
   * 逐条告诉上层撤回待办，别留一张点了会报错的卡（FR-PRV-06）；也不替人答复一个已经没人等的请求。
   * 进程整个退出时不走这里：那条路上层按“会话退出”自己收尾，不重复记账。
   * 近似，待用真实提供方录制替换：没有录到“挂着审批时被打断”的样本，是按“结果帧一出、这一回合就过去了”推的。
   */
  private withdrawAsks(): void {
    for (const requestId of this.asks.keys()) this.emit({ type: 'request.cancelled', requestId });
    this.asks.clear();
  }

  private onControlRequest(frame: InboundFrame): void {
    const requestId = frame.request_id;
    if (typeof requestId !== 'string' || frame.request === undefined) return;
    if (this.asks.has(requestId)) return;
    const ask = permissionAskOf(frame);
    if (ask === null) {
      // 认不出的控制请求如实回绝，不伪造应答（DP-3）。
      this.send(buildUnsupportedResponse(requestId, frame.request.subtype ?? 'unknown'));
      return;
    }
    const question = questionOf(ask);
    this.asks.set(ask.requestId, { ask, kind: question === null ? 'permission' : 'question' });
    if (question === null) {
      const meta = permissionMeta(ask.toolName, ask.input);
      const exitPlan = ask.toolName === 'ExitPlanMode';
      if (exitPlan && typeof ask.input.plan === 'string' && ask.input.plan.trim()) {
        this.emit({ type: 'text.delta', text: ask.input.plan });
      }
      this.emit({
        type: 'permission.request',
        requestId: ask.requestId,
        summary: exitPlan ? 'ExitPlanMode · 退出计划模式并开始执行' : summarizeToolUse(ask.toolName, ask.input),
        options: [...PERMISSION_OPTIONS],
        kind: exitPlan ? 'other' : meta.kind,
        detail: meta.detail,
        ...(exitPlan ? { toolName: ask.toolName, optionOutcomes: null } : { optionOutcomes: OPTION_OUTCOMES }),
      });
    } else {
      this.emit({ type: 'question', requestId: ask.requestId, text: question.text, options: question.options });
    }
  }

  private onControlResponse(frame: InboundFrame): void {
    const response = frame.response;
    if (!response || this.killRequested) return;
    const transition = this.switching;
    if (transition && response.request_id === transition.id) {
      if (transition.kind === 'effort') {
        if (response.subtype !== 'success') {
          // 收到明确拒绝时设置未变。超时或中断则仍需下次重新确认。
          if (response.subtype === 'error') this.appliedEffort = transition.previous;
          this.failMode('Claude 未接受此推理强度，消息没有发送。请恢复默认或更新 Claude Code');
          return;
        }
        clearTimeout(transition.timer);
        this.switching = undefined;
        this.appliedEffort = transition.level;
        this.pump();
        return;
      }
      if (!confirmedMode(response, transition.mode)) {
        this.failMode('Claude 未确认请求的工作模式，消息没有发送。请检查命令行版本或重新启动会话');
        return;
      }
      clearTimeout(transition.timer);
      this.switching = undefined;
      this.mustRestore = transition.mode === 'plan';
      this.deliver();
      this.pump();
      return;
    }
    if (response.subtype === 'error' && response.request_id === this.interruptRequestId) {
      this.options.onInterruptUnsupported?.();
    }
  }

  private send(line: string): void {
    this.options.sink.write(line);
  }

  private emit(event: ProviderEvent): void {
    this.options.emit(event);
  }

  private assertAlive(): void {
    if (!this.aliveFlag || this.killRequested) throw new Error('会话已经结束，这条指令没有送达');
  }
}
