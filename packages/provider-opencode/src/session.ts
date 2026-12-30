/**
 * 一个线程上的 OpenCode 会话：把事件流里的事件翻译成提供方事件，把操作翻译成接口调用。
 * 不碰进程、不碰网络，所以可以拿照官方接口描述写的事件流直接回放来测（FR-PRV-04）。
 *
 * 线程只有一个 OpenCode 会话，但它起的子智能体各有自己的会话标识：
 * 子智能体的权限请求照样往上转，并标明是谁提的（FR-PRM-04）；它们的文字和工具不冒充主线程。
 */
import type { DeliveryReceipt, ProviderEvent, ProviderSession } from '@marina/provider-core';
import { OpenCodeApiError, type OpenCodeClient } from './client.ts';
import {
  clip,
  declinedMessage,
  describePermission,
  describeProviderError,
  isRecord,
  numberField,
  OPTION_OUTCOMES,
  permissionKind,
  permissionOptions,
  permissionPaths,
  stringArrayField,
  stringField,
  textOfContent,
  toolSummary,
  usageOf,
  type PermissionAsk,
  type PermissionDecision,
  type ServerEvent,
  type StepUsage,
} from './protocol.ts';

/** 会话要往外做的事。驱动把它接到 HTTP 客户端上；测试里换成记录调用的桩。 */
export interface SessionApi {
  prompt(sessionId: string, text: string, delivery: 'steer' | null): Promise<void>;
  interrupt(sessionId: string): Promise<boolean | null>;
  replyPermission(
    sessionId: string,
    requestId: string,
    decision: PermissionDecision,
    message: string | null,
  ): Promise<void>;
}

export interface OpenCodeSessionOptions {
  emit: (event: ProviderEvent) => void;
  api: SessionApi;
  /** 结束服务进程。不给时 kill() 直接收尾（只在测试里这样）。 */
  onKill?: () => void;
  now?: () => number;
}

/** 一次工具调用的记录，按提供方的调用标识存。 */
interface ToolRecord {
  callId: string;
  name: string;
  children?: Set<string>;
  /** 真正开始执行时给的那份输入。 */
  calledInput: Record<string, unknown> | null;
  /** 输入流水结束时的全文。有的提供方版本只在开始执行时才给输入。 */
  inputText: string | null;
  reported: boolean;
  settled: boolean;
}

const MAX_QUEUED = 64;
const PREVIEW_LIMIT = 2000;
const SUMMARY_LIMIT = 200;
const INPUT_LIMIT = 2000;

export class OpenCodeSession implements ProviderSession {
  private readonly emit: (event: ProviderEvent) => void;
  private readonly api: SessionApi;
  private readonly onKill: (() => void) | undefined;
  private state: 'starting' | 'ready' | 'exited' = 'starting';
  /** OpenCode 自己的会话标识。恢复会话时原样带回。 */
  sessionId: string | null = null;
  /** 就绪之前收到的输入，就绪后按顺序补发。 */
  private readonly queued: { text: string; resolve: (receipt: DeliveryReceipt) => void }[] = [];
  private running = false;
  private awaitingStart = false;
  private stopOnStart = false;
  private turnNumber = 0;
  private interruptRequested = false;
  private killRequested = false;
  private readonly stepModels = new Map<string, string>();
  private readonly usage = new Map<string | undefined, StepUsage>();
  private readonly usageIds = new Set<string>();
  private readonly tools = new Map<string, ToolRecord>();
  private readonly asks = new Map<string, PermissionAsk>();
  private readonly answered = new Set<string>();
  /** 子会话的标识 → 该叫它什么（发起它的那次子智能体调用的名字或说明）。 */
  private readonly children = new Map<string, string>();

  constructor(options: OpenCodeSessionOptions) {
    this.emit = options.emit;
    this.api = options.api;
    this.onKill = options.onKill;
  }

  get alive(): boolean {
    return this.state !== 'exited';
  }

  get isReady(): boolean {
    return this.state === 'ready';
  }

  /** 会话建好了（或者接上了原来的那个），可以收输入了。 */
  ready(sessionId: string): void {
    if (!this.alive || this.killRequested || this.isReady) return;
    this.sessionId = sessionId;
    this.state = 'ready';
    this.emit({ type: 'session.ready', sessionId });
    const initial = this.queued.shift();
    if (initial) void this.sendPrompt(initial.text).then(initial.resolve);
  }

  write(text: string): void {
    void this.writeWithReceipt(text);
  }

  writeWithReceipt(text: string): Promise<DeliveryReceipt> {
    this.assertAlive();
    if (this.killRequested) throw new Error('会话正在结束，未发送这条消息');
    // 编排器只在空闲时发送新回合。首条输入之后的引导要等 started，否则可能被服务误当成另一轮。
    if (this.state === 'starting' || this.awaitingStart) {
      if (this.queued.length >= MAX_QUEUED) throw new Error('会话还没就绪，排着等待的输入已经太多了');
      return new Promise(resolve => this.queued.push({ text, resolve }));
    }
    return this.sendPrompt(text);
  }

  /**
   * 答复一条权限请求。选项标识就是提供方自己的说法（once / always / reject），原样送回去（FR-PRM-03）。
   * 直接输入文字等价于“拒绝并给出反馈”，反馈原样交给智能体（FR-PRM-05）。
   */
  respond(requestId: string, response: { optionId: string } | { text: string }): void {
    this.assertAlive();
    const ask = this.asks.get(requestId) ?? null;
    const sessionID = ask?.sessionID ?? this.sessionId;
    if (sessionID === null) throw new Error('会话还没就绪，这条答复没有地方送');
    let decision: PermissionDecision;
    let feedback: string | null = null;
    if ('text' in response) {
      decision = 'reject';
      feedback = response.text;
    } else if (response.optionId === 'once' || response.optionId === 'always' || response.optionId === 'reject') {
      decision = response.optionId;
    } else {
      throw new Error(`这个选项不在请求里：${response.optionId}`);
    }
    // 拒绝总是带着说明：OpenCode 收到一句说明都没有的拒绝，会把整轮执行当成取消。
    const message =
      decision === 'reject'
        ? ask === null
          ? declinedWithoutAsk(feedback)
          : declinedMessage(ask, feedback)
        : null;
    this.asks.delete(requestId);
    this.answered.add(requestId);
    void this.api
      .replyPermission(sessionID, requestId, decision, message)
      .catch((error: unknown) => this.emit({ type: 'error', message: `答复没有送到 OpenCode：${describeError(error)}` }));
  }

  /** 打断当前这一轮。请求可能晚于实际完成，仍以提供方最终报告为准。 */
  interrupt(): void {
    this.assertAlive();
    const sessionId = this.sessionId;
    if (this.interruptRequested) return;
    if (sessionId === null || !this.running) {
      // 进程已启动和模型开始运行是两个不同信号。只有待交付或等待执行的输入才排队停止。
      if (this.queued.length || this.awaitingStart) this.stopOnStart = true;
      return;
    }
    const turn = this.turnNumber;
    this.interruptRequested = true;
    void this.api
      .interrupt(sessionId)
      .then((interrupted) => {
        // 当时没有在跑的东西：没什么可打断的。
        if (this.turnNumber === turn && interrupted === false) this.interruptRequested = false;
      })
      .catch((error: unknown) => {
        if (!this.running || this.turnNumber !== turn || this.killRequested) return;
        this.interruptRequested = false;
        this.emit({ type: 'error', message: `没能打断这一轮：${describeError(error)}` });
      });
  }

  // 结构化驱动没有终端窗口可调。
  resize(): void {}

  kill(): void {
    if (!this.alive || this.killRequested) return;
    this.killRequested = true;
    if (this.onKill === undefined) this.finish({ exitCode: 0, signal: null });
    else this.onKill();
  }

  /** 事件流里来了一条事件。不是这个线程的（也不是它子智能体的）直接忽略。 */
  handle(event: ServerEvent): void {
    if (!this.alive || this.killRequested || this.sessionId === null) return;
    const data = event.data;
    const mine = stringField(data, 'sessionID') === this.sessionId;
    const localId = mine ? stringField(data, 'id') : null;
    const toolId = localId === null ? null : callIdOf(data, localId);
    switch (event.type) {
      case 'session.execution.started':
        if (mine && !this.running) this.beginTurn();
        return;
      case 'session.execution.succeeded':
        if (mine) this.endTurn('completed');
        return;
      case 'session.execution.interrupted': {
        if (!mine) return;
        const reason = stringField(data, 'reason');
        this.endTurn('interrupted', reason === null || reason === 'user' ? undefined : `这一轮被打断了（${reason}）`);
        return;
      }
      case 'session.execution.failed': {
        if (!mine) return;
        const message = describeProviderError(data.error);
        this.reportLimit(data.error, event.created, null);
        if (this.running) this.endTurn('error', message);
        else this.emit({ type: 'error', message });
        return;
      }
      case 'session.retry.scheduled': {
        if (!mine) return;
        const error = data.error;
        if (this.reportLimit(error, event.created, numberField(data, 'at'))) return;
        const attempt = numberField(data, 'attempt');
        this.emit({
          type: 'error',
          message: `OpenCode 过一会儿会自动重试${attempt === null ? '' : `（第 ${attempt} 次）`}：${describeProviderError(error)}`,
        });
        return;
      }
      case 'session.step.started': {
        if (!mine || !this.running) return;
        const message = stringField(data, 'assistantMessageID');
        const model = isRecord(data.model) ? stringField(data.model, 'id') : null;
        if (message && model && model.length <= 128) this.stepModels.set(message, model);
        return;
      }
      case 'session.step.ended':
      case 'session.step.failed': {
        if (!mine || !this.running) return;
        const usage = usageOf(data.tokens);
        if (usage === null) return;
        // 断线后可能再次收到同一个事件。同一消息可有多个步骤，不能凭消息标识或相同计数去重。
        if (event.id && event.id.length <= 256) {
          if (this.usageIds.has(event.id)) return;
          this.usageIds.add(event.id);
          if (this.usageIds.size > 2048) this.usageIds.delete(this.usageIds.values().next().value!);
        }
        const message = stringField(data, 'assistantMessageID');
        const model = message ? this.stepModels.get(message) : undefined;
        const total = this.usage.get(model);
        if (!total) {
          this.usage.set(model, usage);
          return;
        }
        total.inputTokens += usage.inputTokens;
        total.outputTokens += usage.outputTokens;
        if (usage.cachedTokens) total.cachedTokens = (total.cachedTokens ?? 0) + usage.cachedTokens;
        if (usage.cacheWriteTokens) total.cacheWriteTokens = (total.cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
        return;
      }
      case 'session.text.delta': {
        if (!mine) return;
        const delta = stringField(data, 'delta');
        if (delta !== null && delta !== '') this.emit({ type: 'text.delta', text: delta });
        return;
      }
      case 'session.tool.input.started': {
        if (toolId === null || this.tools.has(toolId)) return;
        this.tools.set(toolId, {
          callId: toolId,
          name: stringField(data, 'name') ?? '工具',
          calledInput: null,
          inputText: null,
          reported: false,
          settled: false,
        });
        return;
      }
      case 'session.tool.input.ended': {
        const tool = toolId === null ? undefined : this.tools.get(toolId);
        const text = stringField(data, 'text');
        if (tool !== undefined && text !== null) tool.inputText = text;
        return;
      }
      case 'session.tool.called': {
        const tool = toolId === null ? null : this.toolOf(toolId);
        if (tool === null || tool.reported) return;
        tool.reported = true;
        if (isRecord(data.input)) tool.calledInput = data.input;
        const input = isRecord(data.input)
          ? clip(JSON.stringify(data.input), INPUT_LIMIT)
          : tool.inputText === null
            ? null
            : clip(tool.inputText, INPUT_LIMIT);
        this.emit({
          type: 'tool.call',
          callId: tool.callId,
          name: tool.name,
          summary: toolSummary(tool.name, isRecord(data.input) ? data.input : tool.inputText),
          input,
        });
        return;
      }
      case 'session.tool.success': {
        const tool = toolId === null ? null : this.toolOf(toolId);
        if (tool === null) return;
        const text = textOfContent(data.content);
        this.settle(tool, true, text === '' ? '完成' : clip(firstLine(text), SUMMARY_LIMIT), text);
        return;
      }
      case 'session.tool.failed': {
        const tool = toolId === null ? null : this.toolOf(toolId);
        if (tool === null) return;
        const aborted = isRecord(data.error) && stringField(data.error, 'type') === 'aborted';
        this.settle(
          tool,
          false,
          aborted ? '被打断，没有做完' : clip(describeProviderError(data.error), SUMMARY_LIMIT),
          textOfContent(data.content),
        );
        return;
      }
      case 'session.tool.progress': {
        // 子智能体开始跑之后，提供方在进度里报出它自己的会话标识。记下来，它提的权限请求才知道是谁的。
        const child = isRecord(data.metadata) ? stringField(data.metadata, 'sessionID') : null;
        const tool = toolId === null ? undefined : this.tools.get(toolId);
        if (child === null || child === this.sessionId || this.children.has(child) || tool === undefined) return;
        if (tool.name !== 'subagent' || tool.settled) return;
        const name = childName(tool);
        this.children.set(child, name);
        (tool.children ??= new Set()).add(child);
        this.emit({ type: 'background.started', taskId: child, name, scope: 'turn', nativeAgent: true });
        return;
      }
      case 'permission.asked':
        this.onPermissionAsked(data);
        return;
      case 'permission.replied': {
        // 已经有人答复了（也可能是别的客户端）。留着也没有什么可答的了。
        const requestID = stringField(data, 'requestID');
        if (requestID !== null && this.asks.get(requestID)?.sessionID === data.sessionID) this.cancelAsk(requestID);
        return;
      }
      case 'form.created': {
        if (!isRecord(data.form) || stringField(data.form, 'sessionID') !== this.sessionId) return;
        const title = stringField(data.form, 'title') ?? '未命名';
        this.emit({
          type: 'error',
          message: `OpenCode 弹出了一张表单「${title}」。这个驱动还不能代为回答表单，这一轮会一直等着；可以打断它，或者换个不带表单的问法。`,
        });
        return;
      }
      case 'session.deleted':
        if (mine) this.emit({ type: 'error', message: '这个 OpenCode 会话被删掉了，之后的对话接不上' });
        return;
      case 'location.shutdown':
        this.emit({ type: 'error', message: 'OpenCode 服务正在关闭' });
        return;
      default:
        // 思考过程、压缩、收件箱之类的进展不往前传，也不解读。
        return;
    }
  }

  /** 网络故障也有重试时间。仅将提供方明确的限流、过载或配额错误归入额度受限。 */
  private reportLimit(error: unknown, created: number | null, at: number | null): boolean {
    if (!isRecord(error)) return false;
    const type = stringField(error, 'type') ?? '';
    if (error.status !== 429 && !/^(?:rate_limit|quota|usage_limit|overloaded|insufficient_quota)(?:_exceeded|_error)?$/.test(type)) return false;
    const delay = numberField(error, 'retryAfterMs');
    const resetAt = at !== null && at > 1e12 ? at
      : created !== null && delay !== null && delay >= 0 ? created + delay : null;
    this.emit({ type: 'rateLimited', resetAt: resetAt !== null && Number.isSafeInteger(resetAt) ? resetAt : null });
    return true;
  }

  private beginTurn(): void {
    this.turnNumber++;
    this.awaitingStart = false;
    this.running = true;
    this.interruptRequested = false;
    if (this.stopOnStart) {
      this.stopOnStart = false;
      this.failQueued('该轮已请求停止，未发送追加指令。');
      this.interrupt();
    } else {
      for (const entry of this.queued.splice(0)) void this.sendPrompt(entry.text).then(entry.resolve);
    }
  }

  private failQueued(detail: string): void {
    for (const entry of this.queued.splice(0)) entry.resolve({ state: 'failed', detail });
  }

  private cancelAsk(requestId: string): void {
    if (!this.asks.delete(requestId)) return;
    this.answered.add(requestId);
    this.emit({ type: 'request.cancelled', requestId });
  }

  /** 先恢复订阅再取快照。查询期间事件流仍在运行，旧快照不能结束新回合或撤销新请求。 */
  async reconcile(client: Pick<OpenCodeClient, 'execution' | 'pendingPermissions'>, directory: string, signal: AbortSignal) {
    if (!this.sessionId || (!this.running && !this.awaitingStart)) return;
    const turn = this.turnNumber;
    const running = this.running;
    const before = new Map(this.asks);
    const [execution, pending] = await Promise.allSettled([
      client.execution(this.sessionId), client.pendingPermissions(directory),
    ]);
    if (!this.alive || this.killRequested || signal.aborted || this.turnNumber !== turn ||
        this.running !== running || (!running && !this.awaitingStart)) return;
    if (execution.status === 'fulfilled') {
      const result = execution.value;
      if (result === 'running') {
        // 事件流断开时漏掉了 started，活动会话列表同样是提供方明确的执行信号。
        if (!running) this.beginTurn();
      } else if (running) {
        if (result === 'succeeded') this.endTurn('completed');
        else if (result === 'interrupted') this.endTurn('interrupted');
        else this.endTurn('error', result === 'failed' ? 'OpenCode 报告这一轮在断线时失败了。' :
          'OpenCode 已结束本轮，但没有返回结果。请先检查会话记录和本地改动。');
        return;
      }
    } else {
      this.emit({ type: 'notice', message: '事件流已重连，暂时无法核对 OpenCode 的执行状态。' });
    }
    if (pending.status === 'fulfilled') {
      const open = new Set(pending.value.map(p => p.id));
      for (const [id, previous] of before) {
        if (this.asks.get(id) === previous && !open.has(id)) this.cancelAsk(id);
      }
      this.resyncPermissions(pending.value);
    } else {
      this.emit({ type: 'notice', message: '未能核对 OpenCode 的待审批请求。' });
    }
  }

  /** 只补报断开期间新增的审批。 */
  resyncPermissions(asks: readonly Record<string, unknown>[]): void {
    if (!this.alive) return;
    for (const ask of asks) this.onPermissionAsked(ask);
  }

  /**
   * 服务进程结束了。没结束的回合如实收尾：是我们要求结束的算打断，否则算出错；
   * 没有结果的工具调用补上一条结果，未决的请求随之作废（FR-PRV-06）。
   */
  finish(exit: { exitCode: number; signal: number | null; error?: string }): void {
    if (!this.alive) return;
    const undelivered = this.queued.length;
    const startupFailed = this.state === 'starting' && !this.killRequested && exit.error !== undefined;
    this.failQueued('OpenCode 尚未就绪，消息没有送出。');
    const wasRunning = this.running;
    this.state = 'exited';
    if (wasRunning) {
      if (this.interruptRequested || this.killRequested) this.endTurn('interrupted');
      else this.endTurn('error', exit.error ?? 'OpenCode 服务在回合结束之前退出了');
    } else if (exit.error !== undefined) {
      this.emit({ type: 'error', message: exit.error });
    }
    if (undelivered > 0) {
      this.emit({ type: 'error', message: `会话没能启动，排着等待的 ${undelivered} 条输入没有送达` });
    }
    this.asks.clear();
    this.emit({ type: 'exited', exitCode: exit.exitCode, signal: exit.signal, ...(startupFailed ? { startupFailed } : {}) });
  }

  private async sendPrompt(text: string): Promise<DeliveryReceipt> {
    const sessionId = this.sessionId;
    if (sessionId === null || this.killRequested) return { state: 'failed', detail: '会话已停止，消息没有送出。' };
    const steering = this.running;
    const turn = this.turnNumber;
    if (!steering) this.awaitingStart = true;
    try {
      // 回合还在进行时只有“插话”会走到这里：普通的追加消息由上层压到回合结束再送（FR-THR-12）。
      await this.api.prompt(sessionId, text, steering ? 'steer' : null);
      return { state: 'sent', detail: null };
    } catch (error) {
      const rejected = error instanceof OpenCodeApiError && error.status >= 400 && error.status < 500;
      const message = rejected
        ? `消息没有送到 OpenCode：${describeError(error)}。没送出去的是：“${clip(text, 80)}”`
        : '没有收到 OpenCode 的消息回执。请核对会话，避免重复发送。';
      const receipt: DeliveryReceipt = { state: rejected ? 'failed' : 'unconfirmed', detail: message };
      if (!this.alive || this.killRequested || turn !== this.turnNumber) return receipt;
      this.emit({ type: 'error', message });
      if (!steering && this.awaitingStart) {
        this.awaitingStart = this.stopOnStart = false;
        this.failQueued('无法确认回合已经开始，未发送追加指令。');
        this.emit({ type: 'turn.ended', reason: 'error' });
      }
      return receipt;
    }
  }

  private onPermissionAsked(data: Record<string, unknown>): void {
    const requestId = stringField(data, 'id');
    const sessionID = stringField(data, 'sessionID');
    if (requestId === null || sessionID === null || this.answered.has(requestId) || this.asks.has(requestId)) return;
    const ask: PermissionAsk = {
      requestId,
      sessionID,
      action: stringField(data, 'action') ?? '操作',
      resources: stringArrayField(data, 'resources') ?? [],
      save: stringArrayField(data, 'save') ?? [],
      message: stringField(data, 'message'),
    };
    this.asks.set(requestId, ask);
    const options = permissionOptions(ask);
    const outcomes: Record<string, 'allow' | 'deny'> = {};
    for (const option of options) outcomes[option.id] = OPTION_OUTCOMES[option.id] ?? 'deny';
    this.emit({
      type: 'permission.request',
      requestId,
      summary: describePermission(ask),
      options,
      // 类别只认得准的两类；认不准的不乱猜，上层一律问人。
      kind: permissionKind(ask.action) ?? 'other',
      // 不是主会话提的就是子智能体提的（这个服务只服务这一个线程）。叫不出名字时也标明是子智能体。
      agentName: sessionID === this.sessionId ? null : (this.children.get(sessionID) ?? '子智能体'),
      detail: { command: this.shellCommand(ask, data.source), paths: permissionPaths(ask) },
      optionOutcomes: outcomes,
    });
  }

  /** resources 和 save 是审批的匹配范围。只展示来源工具实际给出的完整命令，不解析或重组 shell 语句。 */
  private shellCommand(ask: PermissionAsk, source: unknown): string[] | null {
    if (ask.action !== 'shell' || ask.sessionID !== this.sessionId || !isRecord(source) || source.type !== 'tool') return null;
    const message = stringField(source, 'messageID');
    const id = stringField(source, 'id');
    if (!message || !id) return null;
    const tool = this.tools.get(message + ':' + id);
    if (!tool?.calledInput || tool.name !== 'shell' || tool.settled) return null;
    const command = stringField(tool.calledInput, 'command');
    return command ? [command] : null;
  }

  /** 取这次调用的记录。没见过它开始（事件流断过）也补一条占位，结果才对得上调用。 */
  private toolOf(toolId: string): ToolRecord {
    const existing = this.tools.get(toolId);
    if (existing !== undefined) return existing;
    const created: ToolRecord = {
      callId: toolId,
      name: '工具',
      calledInput: null,
      inputText: null,
      reported: false,
      settled: false,
    };
    this.tools.set(toolId, created);
    return created;
  }

  /** 调用还没报出去就先有结果（事件流断过）：先把调用报出去，结果才有所指。 */
  private settle(tool: ToolRecord, ok: boolean, summary: string, output: string): void {
    if (tool.settled) return;
    tool.settled = true;
    this.reportCall(tool);
    this.endChildren(tool, ok ? undefined : 'failed');
    this.emit({ type: 'tool.result', callId: tool.callId, ok, summary, outputPreview: clip(output, PREVIEW_LIMIT) });
  }

  private endChildren(tool: ToolRecord, outcome?: 'failed' | 'unconfirmed') {
    if (!tool.children) return;
    for (const taskId of tool.children) {
      this.children.delete(taskId);
      this.emit({ type: 'background.ended', taskId, ...(outcome ? { outcome } : {}) });
    }
    tool.children.clear();
  }

  private reportCall(tool: ToolRecord): void {
    if (tool.reported) return;
    tool.reported = true;
    this.emit({ type: 'tool.call', callId: tool.callId, name: tool.name, summary: toolSummary(tool.name, tool.calledInput), input: null });
  }

  private endTurn(reason: 'completed' | 'interrupted' | 'error', message?: string): void {
    if (!this.running) return;
    this.running = false;
    this.interruptRequested = false;
    for (const tool of this.tools.values()) {
      if (tool.settled) continue;
      tool.settled = true;
      this.reportCall(tool);
      this.endChildren(tool, 'unconfirmed');
      this.emit({ type: 'tool.closed', callId: tool.callId, reason });
    }
    this.tools.clear();
    this.asks.clear();
    this.answered.clear();
    this.children.clear();
    // 每轮每个模型只结算一次。重放标识跨轮保留，避免上一轮的事件再次入账。
    for (const [model, usage] of this.usage) {
      this.emit({ type: 'usage', ...(model ? { model } : {}), ...usage, contextUsedPct: null });
    }
    this.usage.clear();
    this.stepModels.clear();
    this.emit({ type: 'turn.ended', reason, ...(message === undefined ? {} : { message }) });
  }

  private assertAlive(): void {
    if (!this.alive || this.killRequested) throw new Error('会话已经结束');
  }
}

/** 工具调用的标识：提供方的调用标识只在一条消息里保证不重复，前面带上消息的标识。 */
function callIdOf(data: Record<string, unknown>, toolId: string): string {
  return `${stringField(data, 'assistantMessageID') ?? ''}:${toolId}`;
}

/** 已经不记得这条请求的原话时用的拒绝说明。 */
function declinedWithoutAsk(feedback: string | null): string {
  const note = feedback === null || feedback.trim() === '' ? '' : `，并说明：“${feedback.trim()}”`;
  return `用户拒绝了这次请求${note}。不要原样重试；跳过它继续，或者问用户怎么办。`;
}

/** 子智能体的叫法：优先用它自己的名字，其次用这次调用的说明。 */
function childName(tool: ToolRecord): string {
  const input = tool.calledInput;
  const agent = input === null ? null : stringField(input, 'agent');
  if (agent !== null && agent !== '') return agent;
  const description = input === null ? null : stringField(input, 'description');
  return description !== null && description !== '' ? clip(description, 60) : '子智能体';
}

function firstLine(text: string): string {
  return text.split('\n', 1)[0] ?? '';
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
