import type { ProviderInstance } from './types.ts';

/**
 * 每个提供方实例自己的回合闸门（FR-PRV-17）：同时进行的回合不超过实例的上限，超出的排队，排队时给出原因；
 * 实例“额度受限”时新回合一律先不启动，哪怕有空位（与 FR-PRV-07 联动——再往一个正在被限流的提供方里塞回合，只会多几个失败的回合）。
 *
 * 只放在内存里：服务重启后提供方会话都不在了，计数与队列也该从零开始。
 * 这里不做定时器：到点是不是该解除，等调用方来问的时候按时钟判断（DP-10：不靠计时器伪造状态）。
 */

/** 一个回合为什么还没开始。界面照它说明原因。 */
export interface TurnWait {
  /** capacity：这个实例同时进行的回合到上限了；rateLimited：实例额度受限。 */
  kind: 'capacity' | 'rateLimited';
  /** 这个实例同时进行的回合上限。 */
  limit: number;
  /** 正在进行的回合数。 */
  active: number;
  /** 排在第几位，从 1 开始。 */
  position: number;
  /** 额度受限时预计恢复的时间（毫秒时间戳）；提供方没给就是 null。 */
  resetAt: number | null;
}

export type TurnGrant = { granted: true } | { granted: false; wait: TurnWait };

export interface TurnGateStatus {
  active: number;
  waiting: number;
  rateLimited: boolean;
  resetAt: number | null;
}

export interface TurnGateDeps {
  now?: () => number;
  /** 提供方没给恢复时间时，先按住多久（默认 60 秒）；其间这个实例上有回合正常结束，就提前解除。 */
  defaultHoldMs?: number;
}

interface Gate {
  active: number;
  /** 排队中的线程，先来地在前面。 */
  waiting: string[];
  /** 按到什么时候；null 表示没有被按住。 */
  heldUntil: number | null;
}

const DEFAULT_HOLD_MS = 60_000;

type Limited = Pick<ProviderInstance, 'id' | 'maxConcurrentTurns'>;

export class TurnGate {
  private readonly gates = new Map<string, Gate>();
  private readonly now: () => number;
  private readonly defaultHoldMs: number;

  constructor(deps: TurnGateDeps = {}) {
    this.now = deps.now ?? Date.now;
    this.defaultHoldMs = deps.defaultHoldMs ?? DEFAULT_HOLD_MS;
  }

  private gate(instanceId: string): Gate {
    let gate = this.gates.get(instanceId);
    if (gate === undefined) {
      gate = { active: 0, waiting: [], heldUntil: null };
      this.gates.set(instanceId, gate);
    }
    return gate;
  }

  /** 按住的时间已经过了就当作没被按住。 */
  private expireHold(gate: Gate): void {
    if (gate.heldUntil !== null && gate.heldUntil <= this.now()) gate.heldUntil = null;
  }

  private position(gate: Gate, threadId: string): number {
    const index = gate.waiting.indexOf(threadId);
    if (index === -1) gate.waiting.push(threadId);
    return index === -1 ? gate.waiting.length : index + 1;
  }

  /**
   * 一个回合想在这个实例上开始。拿到了就占一个名额；拿不到就把线程排进队列，并说明在等什么。
   * 排队中的线程以后由 settle 放行，调用方到那时再真正启动它的回合。
   */
  acquire(instance: Limited, threadId: string): TurnGrant {
    const gate = this.gate(instance.id);
    this.expireHold(gate);
    if (gate.heldUntil !== null) {
      return {
        granted: false,
        wait: { kind: 'rateLimited', limit: instance.maxConcurrentTurns, active: gate.active, position: this.position(gate, threadId), resetAt: gate.heldUntil },
      };
    }
    // 调用方可能在放行时按持久化的副作用顺序逐条重试。新来的回合不能越过队首。
    if (gate.active >= instance.maxConcurrentTurns || (gate.waiting.length > 0 && gate.waiting[0] !== threadId)) {
      return {
        granted: false,
        wait: { kind: 'capacity', limit: instance.maxConcurrentTurns, active: gate.active, position: this.position(gate, threadId), resetAt: null },
      };
    }
    if (gate.waiting[0] === threadId) gate.waiting.shift();
    gate.active += 1;
    return { granted: true };
  }

  /** 一个回合结束了，让出一个名额。它不会直接放行排队中的线程：那是 settle 的事。 */
  release(instanceId: string): void {
    const gate = this.gates.get(instanceId);
    if (gate === undefined) return;
    gate.active = Math.max(0, gate.active - 1);
  }

  /**
   * 现在能启动哪些排队中的回合：按先来后到，放到上限为止。返回拿到名额的线程，调用方要为它们真正启动回合；
   * 启动不了的就替它 release，否则这个名额会一直被占着。被按住（额度受限）时一个都不放。
   */
  settle(instance: Limited): string[] {
    const gate = this.gate(instance.id);
    this.expireHold(gate);
    const granted: string[] = [];
    while (gate.heldUntil === null && gate.active < instance.maxConcurrentTurns && gate.waiting.length > 0) {
      const next = gate.waiting.shift();
      if (next === undefined) break;
      gate.active += 1;
      granted.push(next);
    }
    return granted;
  }

  /**
   * 提供方报了额度受限（FR-PRV-07）。给了恢复时间就按到那个时间；没给就先按住一阵子。
   * 已经在跑的回合不打扰，只是不再启动新的。
   */
  noteRateLimited(instanceId: string, resetAt: number | null): void {
    const gate = this.gate(instanceId);
    if (resetAt === null) {
      gate.heldUntil = this.now() + this.defaultHoldMs;
      return;
    }
    if (resetAt > this.now()) gate.heldUntil = resetAt;
  }

  /** 这个实例上有回合正常结束了：提供方又能服务了，不再按住。 */
  clearRateLimited(instanceId: string): void {
    const gate = this.gates.get(instanceId);
    if (gate !== undefined) gate.heldUntil = null;
  }

  /** 一个排队中的线程不等了（被停止、归档或撤销）。它没有占名额，所以不用 release。 */
  cancel(instanceId: string, threadId: string): boolean {
    const gate = this.gates.get(instanceId);
    if (gate === undefined) return false;
    const index = gate.waiting.indexOf(threadId);
    if (index === -1) return false;
    gate.waiting.splice(index, 1);
    return true;
  }

  /** 一个排队中的线程此刻在等什么。不在排队就返回 null。原因会变：先是因为并发满，实例被限流后变成额度受限。 */
  waitReason(instance: Limited, threadId: string): TurnWait | null {
    const gate = this.gate(instance.id);
    this.expireHold(gate);
    const index = gate.waiting.indexOf(threadId);
    if (index === -1) return null;
    return gate.heldUntil !== null
      ? { kind: 'rateLimited', limit: instance.maxConcurrentTurns, active: gate.active, position: index + 1, resetAt: gate.heldUntil }
      : { kind: 'capacity', limit: instance.maxConcurrentTurns, active: gate.active, position: index + 1, resetAt: null };
  }

  /** 给设置与界面看的样子。 */
  status(instanceId: string): TurnGateStatus {
    const gate = this.gate(instanceId);
    this.expireHold(gate);
    return { active: gate.active, waiting: gate.waiting.length, rateLimited: gate.heldUntil !== null, resetAt: gate.heldUntil };
  }
}
