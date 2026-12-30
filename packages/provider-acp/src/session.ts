/**
 * 一个线程上的 ACP 会话：把 JSON-RPC 消息翻译成提供方事件，把操作翻译成 JSON-RPC 消息。
 * 不碰进程，可以拿手写的消息序列直接测。
 *
 * 近似（待用真实提供方录制替换）：第 1 版与第 2 版在同一套方法名上只差几处；这里按“说第 1 版、两种应答都认”来做，
 * 回合结束以第 1 版 session/prompt 的应答为准，第 2 版的 state_update 也认，谁先到用谁。
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ProviderEvent, ProviderSession } from '@marina/provider-core';
import {
  buildAck,
  buildCancel,
  buildClose,
  buildElicitationResponse,
  buildInitialize,
  buildMethodNotFound,
  buildPermissionResponse,
  buildPrompt,
  buildSessionLoad,
  buildSessionNew,
  buildSessionResume,
  describeRpcError,
  elicitationContent,
  handshakeOf,
  isElicitation,
  isResponse,
  looksRateLimited,
  parseLine,
  permissionAskOf,
  permissionEventOf,
  questionOf,
  stopReasonOf,
  updateOf,
  usageOf,
  type Handshake,
  type JsonRpcId,
  type PermissionAsk,
  type QuestionAsk,
  type RpcRequest,
  type RpcResponse,
  type TurnReason,
  type Usage,
} from './protocol.ts';

/** 往提供方的标准输入写一行。进程包装负责接到真正的管道上。 */
export interface SessionSink {
  write(line: string): void;
}

export interface AcpSessionOptions {
  emit: (event: ProviderEvent) => void;
  sink: SessionSink;
  cwd: string;
  /** 握手时告诉智能体对面是谁。 */
  client: { name: string; version: string };
  /** 续接之前的会话时原样带回。 */
  resumeSessionId?: string | null;
  /** 启动阶段就走不下去（握手失败、建不了会话）时，让驱动结束进程。 */
  onGiveUp?: (reason: string) => void;
  /** 结束提供方进程。不给就只把会话标成结束。 */
  onKill?: () => void;
}

type PendingRequest =
  | { kind: 'initialize' }
  | { kind: 'session'; method: 'session/new' | 'session/load' | 'session/resume' }
  | { kind: 'prompt' };

type PendingAsk = { kind: 'permission'; ask: PermissionAsk; rawId: JsonRpcId } | { kind: 'question'; ask: QuestionAsk; rawId: JsonRpcId };

const objectOf = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** 同一个进程里一个线程一个会话。 */
export class AcpSession implements ProviderSession {
  private readonly options: AcpSessionOptions;
  private readonly pendingRequests = new Map<number, PendingRequest>();
  private readonly asks = new Map<string, PendingAsk>();
  /** 同一轮的重复投递只受理一次。JSON-RPC 的数字 9 和字符串 "9" 是两条不同的请求。 */
  private readonly questions = new Map<JsonRpcId, { requestId: string; ask: QuestionAsk }>();
  /** 还没发出去的提示。握手完成前、或者上一轮还在跑时排在这里。 */
  private readonly queue: string[] = [];
  private nextId = 0;
  private phase: 'starting' | 'ready' | 'ended' = 'starting';
  private handshake: Handshake | null = null;
  private sessionId: string | null = null;
  private resumedId: string | null = null;
  private turnOpen = false;
  private interruptRequested = false;
  private killRequested = false;
  private reportedGarbage = false;
  private lastStopReason: unknown;
  private lastUsage: Usage | null = null;
  private aliveFlag = true;

  constructor(options: AcpSessionOptions) {
    this.options = options;
    this.resumedId = options.resumeSessionId ?? null;
  }

  get alive(): boolean {
    return this.aliveFlag;
  }

  /** 提供方自己分配的会话标识。 */
  get currentSessionId(): string | null {
    return this.sessionId;
  }

  /** 进程起来之后由驱动调用：先握手，再建会话或恢复会话。 */
  start(): void {
    this.assertAlive();
    if (this.phase !== 'starting') return;
    const id = this.takeId();
    this.pendingRequests.set(id, { kind: 'initialize' });
    this.send(buildInitialize(id, 1, this.options.client));
  }

  /**
   * 发一条消息。握手还没完成、或者上一轮还在跑时先排着：ACP 一次只跑一轮，
   * 回合进行中发出去的提示会打乱智能体的状态。空消息没有内容可发，不产生一个空回合。
   */
  write(text: string): void {
    this.assertAlive();
    if (text.trim() === '') return;
    if (this.phase !== 'ready' || this.turnOpen) {
      this.queue.push(text);
      return;
    }
    this.sendPrompt(text);
  }

  respond(requestId: string, response: { optionId: string } | { text: string }): void {
    this.assertAlive();
    const pending = this.asks.get(requestId);
    if (pending === undefined) throw new Error('这条请求已经不在了，可能随会话一起结束了');

    if (pending.kind === 'permission') {
      if ('optionId' in response) {
        if (!pending.ask.options.some((option) => option.id === response.optionId)) {
          throw new Error(`这个选项不在请求里：${response.optionId}`);
        }
        this.asks.delete(requestId);
        this.send(buildPermissionResponse(pending.rawId, response.optionId));
        return;
      }
      // 直接输入文字等价于“拒绝并给出反馈”（FR-PRM-05）：优先回“拒绝这一次”，没有可拒绝的选项就回“已取消”。
      // 这段话排到下一轮，反馈不丢。
      this.asks.delete(requestId);
      this.send(buildPermissionResponse(pending.rawId, pending.ask.rejectOptionId));
      this.queue.push(response.text);
      return;
    }

    const ask = pending.ask;
    if ('optionId' in response) {
      if (ask.mode !== 'choice') throw new Error('这个问题要直接写一句答复');
      const content = elicitationContent(ask, response);
      this.asks.delete(requestId);
      this.send(buildElicitationResponse(pending.rawId, 'accept', content));
      return;
    }
    if (ask.mode === 'choice') {
      // 选项式提问收到了文字：按拒绝处理，文字排到下一轮。
      this.asks.delete(requestId);
      this.send(buildElicitationResponse(pending.rawId, 'decline'));
      this.queue.push(response.text);
      return;
    }
    const content = elicitationContent(ask, response);
    this.asks.delete(requestId);
    this.send(buildElicitationResponse(pending.rawId, 'accept', content));
  }

  /**
   * 请求中断当前回合。协议要求：发出取消之后，所有挂着的请求都要如实回“已取消”。
   * 这些请求是 Ruddan 替人作废的，不是人答的：告诉上层把待办撤回，别留一张点了会报错的卡。
   */
  interrupt(): void {
    this.assertAlive();
    if (this.turnOpen) {
      this.interruptRequested = true;
      this.send(buildCancel(this.sessionId ?? ''));
    }
    this.cancelAsks(true);
  }

  resize(): void {
    // 结构化驱动没有终端窗口可调。
  }

  kill(): void {
    if (!this.aliveFlag) return;
    this.killRequested = true;
    // 进程都要没了：上层收到 exited 会自己把待办收掉，不用一条条报。
    this.cancelAsks(false);
    if (this.sessionId !== null) this.send(buildClose(this.sessionId));
    if (this.options.onKill === undefined) this.finish({ exitCode: 0, signal: null });
    else this.options.onKill();
  }

  /** 提供方发来一行。不是 JSON 的行忽略，并如实提示一次（不是错误：什么都没失败）。 */
  handleLine(line: string): void {
    if (!this.aliveFlag) return;
    const message = parseLine(line);
    if (message === null) {
      if (!this.reportedGarbage) {
        this.reportedGarbage = true;
        this.emit({ type: 'notice', message: '提供方发来不是 JSON-RPC 的一行，协议之外的输出被忽略了' });
      }
      return;
    }
    if (isResponse(message)) this.onResponse(message);
    else this.onRequest(message);
  }

  /** 提供方进程结束了。没跑完的那一轮如实收尾，未决的请求随之作废（FR-PRV-06）。 */
  finish(exit: { exitCode: number; signal: number | null; error?: string }): void {
    if (!this.aliveFlag) return;
    const open = this.turnOpen;
    this.turnOpen = false;
    this.pendingRequests.clear();
    this.asks.clear();
    this.questions.clear();
    this.queue.length = 0;
    this.phase = 'ended';
    this.aliveFlag = false;
    if (open) {
      if (this.interruptRequested || this.killRequested) {
        this.emit({ type: 'turn.ended', reason: 'interrupted' });
      } else {
        this.emit({ type: 'turn.ended', reason: 'error', message: exit.error ?? '提供方进程在回合结束前退出了' });
      }
    }
    this.emit({ type: 'exited', exitCode: exit.exitCode, signal: exit.signal });
  }

  private onResponse(message: RpcResponse): void {
    if (typeof message.id !== 'number') return;
    const pending = this.pendingRequests.get(message.id);
    if (pending === undefined) return;
    this.pendingRequests.delete(message.id);

    if (pending.kind === 'initialize') {
      if (message.error !== undefined) {
        this.giveUp(describeRpcError('initialize', message.error));
        return;
      }
      this.handshake = handshakeOf(message.result);
      this.openSession();
      return;
    }

    if (pending.kind === 'session') {
      if (message.error !== undefined) {
        if (pending.method === 'session/new') {
          this.giveUp(describeRpcError('session/new', message.error));
          return;
        }
        // 恢复失败不装作没事：如实说，再开一个新会话。这是提示，不是错误。
        this.emit({ type: 'notice', message: `${describeRpcError(pending.method, message.error)}；改为新会话` });
        this.requestSession('session/new');
        return;
      }
      this.onSessionReady(message.result);
      return;
    }

    if (message.error !== undefined) {
      if (looksRateLimited(message.error.message)) this.emit({ type: 'rateLimited', resetAt: null });
      this.endTurn({ reason: 'error', message: describeRpcError('session/prompt', message.error) }, null);
      return;
    }
    // 第 1 版：停止原因与用量都在应答里。第 2 版应答是空的，回合结束以 state_update 为准；
    // 没收到 state_update 就等到应答，它也是“这一轮确实结束了”的真实信号。
    const result = objectOf(message.result);
    const usage = usageOf(result?.usage) ?? this.lastUsage;
    const stop = result?.stopReason !== undefined ? result.stopReason : this.lastStopReason;
    this.endTurn(stopReasonOf(stop), usage);
  }

  private onRequest(message: RpcRequest): void {
    const id = message.id;
    if (id === undefined) {
      // 通知。会话更新以外的不解读。
      if (message.method === 'session/update') this.onUpdate(message.params);
      return;
    }
    if (message.method === 'session/update') {
      this.onUpdate(message.params);
      this.send(buildAck(id));
      return;
    }
    if (message.method === 'session/request_permission') {
      this.onPermissionRequest(id, message.params);
      return;
    }
    if (isElicitation(message.method)) {
      this.onElicitation(id, message.params);
      return;
    }
    // 智能体调了 Ruddan 没有的方法（读文件、终端、MCP 等）：如实回绝，不假装做到（DP-3）。
    this.send(buildMethodNotFound(id, message.method));
  }

  private onUpdate(params: unknown): void {
    const sessionId = objectOf(params)?.sessionId;
    if (typeof sessionId === 'string' && this.sessionId !== null && sessionId !== this.sessionId) return;
    const signal = updateOf(params);
    if (signal.kind === 'event') {
      this.emit(signal.event);
      return;
    }
    if (signal.kind !== 'turn-end') return;
    if (this.turnOpen) {
      this.endTurn(stopReasonOf(signal.stopReason), signal.usage);
    } else {
      // 第 2 版的状态更新可能先于 session/prompt 的应答到达，记下来，等应答到了用它收尾。
      this.lastStopReason = signal.stopReason;
      this.lastUsage = signal.usage;
    }
  }

  private onPermissionRequest(rawId: JsonRpcId, params: unknown): void {
    const ask = permissionAskOf(params);
    if (ask === null) {
      // 读不出能交给人的样子，就如实回绝，不让智能体一直等。
      this.emit({ type: 'error', message: '收到一条看不懂的权限请求，已经回绝' });
      this.send(buildPermissionResponse(rawId, null));
      return;
    }
    this.asks.set(ask.requestId, { kind: 'permission', ask, rawId });
    this.emit(permissionEventOf(ask));
  }

  private onElicitation(rawId: JsonRpcId, params: unknown): void {
    const previous = this.questions.get(rawId);
    if (previous && this.asks.has(previous.requestId)) return;
    const ask = questionOf(params, rawId);
    // 已处理的原题重发时忽略。提供方复用已释放的序号提出不同问题时仍要接收。
    if (previous && isDeepStrictEqual(previous.ask, ask)) return;
    if (ask.mode === 'unsupported') {
      this.send(buildElicitationResponse(rawId, 'cancel'));
      this.emit({ type: 'error', message: `${ask.why}；这条请求已经回绝` });
      return;
    }
    // 新进程和下一轮都可能从头编号。线程历史需要唯一标识，回给提供方时仍用 pending.rawId。
    const requestId = randomUUID();
    this.questions.set(rawId, { requestId, ask });
    this.asks.set(requestId, { kind: 'question', ask, rawId });
    this.emit({ type: 'question', requestId, text: ask.text, options: ask.mode === 'choice' ? ask.options : null });
  }

  private openSession(): void {
    const handshake = this.handshake;
    if (handshake === null) return;
    if (this.resumedId !== null) {
      if (handshake.protocolVersion === 2) {
        this.requestSession('session/resume', this.resumedId);
        return;
      }
      if (handshake.canLoadSession) {
        this.requestSession('session/load', this.resumedId);
        return;
      }
      this.emit({ type: 'notice', message: '这个智能体不支持恢复会话，改为新会话' });
    }
    this.requestSession('session/new');
  }

  private requestSession(method: 'session/new' | 'session/load' | 'session/resume', sessionId?: string): void {
    const id = this.takeId();
    this.pendingRequests.set(id, { kind: 'session', method });
    if (method === 'session/new') {
      this.send(buildSessionNew(id, this.options.cwd));
      return;
    }
    const target = sessionId ?? this.resumedId ?? '';
    this.send(method === 'session/load' ? buildSessionLoad(id, target, this.options.cwd) : buildSessionResume(id, target, this.options.cwd));
  }

  private onSessionReady(result: unknown): void {
    const given = objectOf(result)?.sessionId;
    this.sessionId = typeof given === 'string' && given !== '' ? given : (this.resumedId ?? this.sessionId);
    this.phase = 'ready';
    this.emit({ type: 'session.ready', sessionId: this.sessionId });
    this.pump();
  }

  private sendPrompt(text: string): void {
    for (const [id, previous] of this.questions) {
      if (!this.asks.has(previous.requestId)) this.questions.delete(id);
    }
    const id = this.takeId();
    this.pendingRequests.set(id, { kind: 'prompt' });
    this.turnOpen = true;
    this.interruptRequested = false;
    this.lastStopReason = undefined;
    this.lastUsage = null;
    this.send(buildPrompt(id, this.sessionId ?? '', text));
  }

  private pump(): void {
    if (this.phase !== 'ready' || this.turnOpen) return;
    const next = this.queue.shift();
    if (next !== undefined) this.sendPrompt(next);
  }

  private endTurn(outcome: { reason: TurnReason; message?: string }, usage: Usage | null): void {
    if (!this.turnOpen) return;
    this.turnOpen = false;
    this.interruptRequested = false;
    if (usage !== null) this.emit({ type: 'usage', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
    this.emit(
      outcome.reason === 'error'
        ? { type: 'turn.ended', reason: 'error', message: outcome.message ?? '回合出错' }
        : { type: 'turn.ended', reason: outcome.reason },
    );
    this.pump();
  }

  /** 挂着的请求一律回“已取消”。withdraw 为真时逐条告诉上层撤回待办（用的是交给 Ruddan 的那个请求标识，也就是这里的键）。 */
  private cancelAsks(withdraw: boolean): void {
    for (const [requestId, pending] of this.asks) {
      if (withdraw) this.emit({ type: 'request.cancelled', requestId });
      if (pending.kind === 'permission') this.send(buildPermissionResponse(pending.rawId, null));
      else this.send(buildElicitationResponse(pending.rawId, 'cancel'));
    }
    this.asks.clear();
  }

  private giveUp(reason: string): void {
    this.emit({ type: 'error', message: reason });
    if (this.options.onGiveUp !== undefined) this.options.onGiveUp(reason);
    else this.finish({ exitCode: 1, signal: null, error: reason });
  }

  private takeId(): number {
    this.nextId += 1;
    return this.nextId;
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
