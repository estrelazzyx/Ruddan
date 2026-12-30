/**
 * 一条连接上的订阅与推送：把线程事件、收件箱变化与原始终端输出按各自的规则送给一个客户端。
 *
 * 本机连接与握手通过的远程连接共用这一套。两者的区别只在两件事：持有多少作用域、能看哪些线程；
 * 这两样在构造时给进来，远程连接在握手通过时再换掉。授权从来不从 Host 或 Origin 推出来。
 */
import type { TerminalService } from './terminal/service.ts';
import type { EventEnvelope, Scope, ServerHello, SessionInfo } from '@marina/contracts';
import type { Orchestrator } from './orchestrator/index.ts';
import type { Connection } from './rpc.ts';

interface Subscription {
  /** 正在重放历史时为 null，新事件先攒着；否则只送序号大于 lastSeq 的事件。 */
  lastSeq: number | null;
  buffered: EventEnvelope[];
}

/** 这条连接的访问范围。 */
export interface Access {
  scopes: readonly Scope[];
  /** 访客链接只能看这一个线程；没有限制时不给。 */
  restrictToThread?: string | undefined;
}

export class EventConnection implements Connection {
  scopes: readonly Scope[];
  restrictToThread: string | undefined;
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly send: (message: unknown) => void;
  private readonly stops: (() => void)[] = [];

  constructor(orchestrator: Orchestrator, send: (message: unknown) => void, access: Access) {
    this.send = send;
    this.scopes = access.scopes;
    this.restrictToThread = access.restrictToThread;
    this.stops.push(
      orchestrator.subscribe((event) => {
        if (!this.maySee(event.threadId)) return;
        this.offer(event);
        // 正文走上面的逐条订阅，开始、结束和真正的状态变化再更新目录。
        // 否则一次长回复会触发所有连接重新拉取目录、通知、审查和看板。
        if (event.payload.type === 'text.delta') return;
        // 线程的摘要可能变了（状态、待办数、归档等），提示客户端重新拉取。
        this.send({ method: 'event', params: { type: 'thread.changed', threadId: event.threadId } });
      }),
      orchestrator.board.subscribe(() => {
        if (this.restrictToThread === undefined && this.scopes.includes('thread:read')) {
          this.send({ method: 'event', params: { type: 'thread.boardChanged' } });
        }
      }),
      // 收件箱的变化由统一投影算一次、所有设备共用一份（FR-INB-06），不由每条连接各自对账。
      // 访客链接收不到：变化里带着别的线程的条目标识。它每次打开首屏时重新取列表。
      orchestrator.onInboxChange((change) => {
        if (this.scopes.includes('thread:read') && this.restrictToThread === undefined) this.send({ method: 'event', params: { type: 'inbox.changed', ...change } });
      }),
      orchestrator.output.subscribe((chunk) => {
        if (this.scopes.includes('terminal:operate') && this.subscriptions.has(chunk.threadId) && this.maySee(chunk.threadId)) this.send({ method: 'output', params: chunk });
      }),
    );
  }

  catchUp(threadId: string): void {
    const existing = this.subscriptions.get(threadId);
    if (existing !== undefined) {
      existing.lastSeq = null;
      existing.buffered = [];
      return;
    }
    this.subscriptions.set(threadId, { lastSeq: null, buffered: [] });
  }

  follow(threadId: string, lastSeq: number): void {
    const subscription = this.subscriptions.get(threadId);
    if (subscription === undefined) return;
    for (const event of subscription.buffered) {
      if (event.seq > lastSeq) this.send({ method: 'event', params: { type: 'thread.event', ...event } });
    }
    subscription.lastSeq = Math.max(lastSeq, ...subscription.buffered.map((event) => event.seq));
    subscription.buffered = [];
  }

  unfollow(threadId: string): boolean {
    return this.subscriptions.delete(threadId);
  }

  private readonly terminals = new Map<string, () => void>();
  private disposed = false;

  watchTerminal(id: string, service: TerminalService): void {
    if (this.disposed) return;
    this.unwatchTerminal(id);
    const visible = (threadId: string) => this.restrictToThread === undefined && this.scopes.includes('terminal:operate') && this.maySee(threadId);
    const frame = service.onFrame(item => {
      if (item.kind !== 'user' || item.terminalId !== id || !visible(item.threadId)) return;
      this.send({ method: 'terminal.frame', params: { terminalId: id, threadId: item.threadId, seq: item.seq, at: item.at,
        dataBase64: Buffer.from(item.data).toString('base64'), foreground: service.frameState(id, item.foreground) } });
    });
    const end = service.onEnded(record => {
      if (record.id !== id) return;
      if (visible(record.threadId)) this.send({ method: 'terminal.ended', params: { terminalId: id, threadId: record.threadId, exitCode: record.exitCode } });
      this.unwatchTerminal(id);
    });
    this.terminals.set(id, () => { frame(); end(); });
  }

  unwatchTerminal(id: string): void {
    this.terminals.get(id)?.();
    this.terminals.delete(id);
  }

  dispose(): void {
    this.disposed = true;
    for (const id of this.terminals.keys()) this.unwatchTerminal(id);
    this.subscriptions.clear();
    for (const stop of this.stops) stop();
    this.stops.length = 0;
  }

  /** 握手通过：从这一刻起按给定的会话鉴权。只有远程网关的连接会调它。 */
  adopt(session: SessionInfo): void {
    this.scopes = [...session.scopes];
    this.restrictToThread = session.guestThreadId ?? undefined;
  }

  private maySee(threadId: string): boolean {
    return this.scopes.includes('thread:read') && (this.restrictToThread === undefined || this.restrictToThread === threadId);
  }

  private offer(event: EventEnvelope): void {
    const subscription = this.subscriptions.get(event.threadId);
    if (subscription === undefined) return;
    if (subscription.lastSeq === null) subscription.buffered.push(event);
    else if (event.seq > subscription.lastSeq) {
      this.send({ method: 'event', params: { type: 'thread.event', ...event } });
      subscription.lastSeq = event.seq;
    }
  }
}

/** hello：这台服务端会什么、这条连接能做什么。远程连接握手通过后会再收到一次。 */
export function helloFrame(input: {
  protocol: number;
  version: string;
  environmentId: string;
  name: string;
  scopes: readonly Scope[];
  sessionId: string | null;
  implemented: readonly string[];
}): { method: 'hello'; params: ServerHello } {
  return {
    method: 'hello',
    params: {
      protocol: input.protocol,
      version: input.version,
      environmentId: input.environmentId,
      name: input.name,
      scopes: [...input.scopes],
      sessionId: input.sessionId,
      implemented: [...input.implemented],
    },
  };
}
