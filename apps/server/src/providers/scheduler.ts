import type { ProviderEvent } from '@marina/provider-core';
import type { Profiles } from './profiles.ts';
import { TurnGate } from './turn-gate.ts';

interface Ticket {
  instanceId: string;
  effectId: number;
  reason: string | null;
}

/**
 * 排队文本始终留在事务性发件箱。这里仅持有对应的名额和排位，不重新提交命令。
 * 线程有已启动的空闲进程时也要重新申请名额，答复和回合内的引导则沿用原名额。
 */
export class ProviderScheduler {
  private readonly gate = new TurnGate();
  private readonly tickets = new Map<string, Ticket>();
  private readonly profiles: Pick<Profiles, 'find'>;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly resume: () => void;

  constructor(profiles: Pick<Profiles, 'find'>, resume: () => void) {
    this.profiles = profiles;
    this.resume = resume;
  }

  /** 只读名额，不占位。自动提醒不能越过排队中的人工消息。 */
  waitReason(instanceId: string): 'unavailable' | 'rateLimited' | 'capacity' | undefined {
    const instance = this.profiles.find(instanceId);
    if (!instance) return 'unavailable';
    const { active, waiting, rateLimited } = this.gate.status(instanceId);
    if (rateLimited) return 'rateLimited';
    if (waiting || active >= instance.maxConcurrentTurns) return 'capacity';
    return undefined;
  }

  admit(threadId: string, instanceId: string, effectId: number, waiting: (reason: string) => void): boolean {
    const ticket = this.tickets.get(threadId);
    if (ticket && ticket.effectId !== effectId) return false;
    if (ticket?.reason === null) return true;
    const instance = this.profiles.find(instanceId);
    if (!instance) throw new Error('未找到该线程使用的实例，请在设置中检查');
    const decision = this.gate.acquire(instance, threadId);
    if (decision.granted) {
      this.tickets.set(threadId, { instanceId, effectId, reason: null });
      if (ticket?.reason) waiting('provider:preparing');
      return true;
    }
    const { kind, position, limit, resetAt } = decision.wait;
    const reason = ['provider', kind, position, resetAt ?? limit].join(':');
    this.tickets.set(threadId, { instanceId, effectId, reason });
    if (resetAt !== null && !this.timers.has(instanceId)) this.wakeAt(instanceId, resetAt);
    if (ticket?.reason !== reason) waiting(reason);
    return false;
  }

  /** 取消未发送的回合或结束已经启动的回合。旧回执不释放下一轮的名额。 */
  release(threadId: string, effectId?: number): boolean {
    const ticket = this.tickets.get(threadId);
    if (!ticket || (effectId !== undefined && ticket.effectId !== effectId)) return false;
    this.tickets.delete(threadId);
    if (ticket.reason === null) this.gate.release(ticket.instanceId);
    else this.gate.cancel(ticket.instanceId, threadId);
    if (!this.gate.status(ticket.instanceId).waiting) this.clearTimer(ticket.instanceId);
    return true;
  }

  observe(threadId: string, event: ProviderEvent): void {
    const ticket = this.tickets.get(threadId);
    if (!ticket || ticket.reason !== null) return;
    const id = ticket.instanceId;
    if (event.type === 'rateLimited') {
      const at = event.resetAt;
      this.gate.noteRateLimited(id, at !== null && Number.isSafeInteger(at) && at <= 8.64e15 ? at : null);
      this.clearTimer(id);
    }
    if (event.type === 'turn.ended' || event.type === 'exited') {
      if (event.type === 'turn.ended' && event.reason === 'completed') {
        this.gate.clearRateLimited(id);
        this.clearTimer(id);
      }
      this.release(threadId);
    }
  }

  close(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.tickets.clear();
  }

  private clearTimer(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  private wakeAt(id: string, deadline: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(id);
      this.resume();
    }, Math.min(2_147_483_647, Math.max(1, deadline - Date.now())));
    this.timers.set(id, timer);
    timer.unref();
  }
}
