/**
 * 按提供方实例限制并发回合（FR-PRV-17、G-07）。
 *
 * 每个提供方实例最多同时跑几个回合，超出的排队，并把原因告诉界面，不让人对着没动静的线程猜。
 * 实例处于「额度受限」期间一个都不放行；解除之后按排队的先后补上，能放几个放几个。
 *
 * 这里只做判定与记账：排队的状态怎么落到线程上、什么时候真的启动，都归调用方。
 * `release`、`drain`、`setLimit`、`markRateLimited` 返回「现在可以启动的回合」，调用方拿去启动。
 * 状态在内存里，重启后清空。
 */

export interface TurnRequest {
  threadId: string;
  instanceId: string;
}

export type HoldingReason = 'instance-limit' | 'rate-limited';

export type Admission =
  | { admitted: true; running: number; limit: number }
  | {
      admitted: false;
      reason: HoldingReason;
      /** 这个实例最多同时跑几个。 */
      limit: number;
      /** 现在占着名额的回合数。 */
      running: number;
      /** 排在前面等着的回合数。 */
      ahead: number;
      /** 额度预计恢复的时刻，毫秒；不是额度受限时是 null。 */
      retryAt: number | null;
    };

export interface AdmissionOptions {
  /** 没有单独设置过的实例的并发上限，默认 1。 */
  defaultLimit?: number;
  now?: () => number;
}

interface InstanceState {
  limit: number;
  running: string[];
  queued: string[];
  rateLimitedUntil: number | null;
}

function assertLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError('并发上限必须是正整数');
}

function assertId(name: string, value: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError(`${name}不能为空`);
}

function clock(at: number, locale: 'zh' | 'en'): string {
  return new Date(at).toLocaleTimeString(locale === 'zh' ? 'zh-CN' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
}

/** 把「没放行」的原因写成界面上可以直接显示的一句话。 */
export function describeHolding(admission: Extract<Admission, { admitted: false }>, locale: 'zh' | 'en' = 'zh'): string {
  if (admission.reason === 'rate-limited') {
    const until = admission.retryAt === null ? '' : locale === 'zh' ? `，预计 ${clock(admission.retryAt, locale)} 恢复` : `; expected back at ${clock(admission.retryAt, locale)}`;
    return locale === 'zh'
      ? `这个智能体的额度用尽了${until}。恢复后按先后继续，你排在第 ${admission.ahead + 1} 位。`
      : `This agent has hit its usage limit${until}. Turns resume in order; you are number ${admission.ahead + 1} in line.`;
  }
  return locale === 'zh'
    ? `这个智能体最多同时跑 ${admission.limit} 个回合，现在都占着。前面的结束后按先后继续，你排在第 ${admission.ahead + 1} 位。`
    : `This agent runs at most ${admission.limit} turn(s) at a time and they are all busy. Turns resume in order; you are number ${admission.ahead + 1} in line.`;
}

export class AdmissionController {
  private readonly instances = new Map<string, InstanceState>();
  private readonly defaultLimit: number;
  private readonly now: () => number;

  constructor(options: AdmissionOptions = {}) {
    this.defaultLimit = options.defaultLimit ?? 1;
    assertLimit(this.defaultLimit);
    this.now = options.now ?? Date.now;
  }

  private stateOf(instanceId: string): InstanceState {
    assertId('提供方实例', instanceId);
    let state = this.instances.get(instanceId);
    if (state === undefined) {
      state = { limit: this.defaultLimit, running: [], queued: [], rateLimitedUntil: null };
      this.instances.set(instanceId, state);
    }
    return state;
  }

  /** 额度受限还没解除。 */
  private limited(state: InstanceState, now: number): boolean {
    return state.rateLimitedUntil !== null && state.rateLimitedUntil > now;
  }

  /**
   * 申请开始一个回合。放行时记下它占着一个名额；不放行时它已经排进队列。
   * 同一个线程重复申请：已经在跑的照旧放行（不多占名额），已经排队的保持原位。
   */
  acquire(request: TurnRequest): Admission {
    assertId('线程', request.threadId);
    const state = this.stateOf(request.instanceId);
    if (state.running.includes(request.threadId)) {
      return { admitted: true, running: state.running.length, limit: state.limit };
    }
    const now = this.now();
    if (!state.queued.includes(request.threadId)) state.queued.push(request.threadId);
    const ahead = state.queued.indexOf(request.threadId);
    if (this.limited(state, now)) {
      return { admitted: false, reason: 'rate-limited', limit: state.limit, running: state.running.length, ahead, retryAt: state.rateLimitedUntil };
    }
    if (state.running.length < state.limit) {
      state.queued.splice(ahead, 1);
      state.running.push(request.threadId);
      return { admitted: true, running: state.running.length, limit: state.limit };
    }
    return { admitted: false, reason: 'instance-limit', limit: state.limit, running: state.running.length, ahead, retryAt: null };
  }

  /** 一个回合结束了，交回名额；返回因此可以启动的回合。 */
  release(request: TurnRequest): TurnRequest[] {
    const state = this.instances.get(request.instanceId);
    if (state === undefined) return [];
    const index = state.running.indexOf(request.threadId);
    if (index !== -1) state.running.splice(index, 1);
    return this.drain(request.instanceId);
  }

  /** 把现在能启动的排队的回合取出来（记成在跑）。额度受限期间一个都不启动。 */
  drain(instanceId?: string): TurnRequest[] {
    const now = this.now();
    const startable: TurnRequest[] = [];
    for (const [id, state] of this.instances) {
      if (instanceId !== undefined && id !== instanceId) continue;
      if (this.limited(state, now)) continue;
      while (state.running.length < state.limit && state.queued.length > 0) {
        const threadId = state.queued.shift() ?? '';
        if (state.running.includes(threadId)) continue;
        state.running.push(threadId);
        startable.push({ threadId, instanceId: id });
      }
    }
    return startable;
  }

  /** 从队列里撤回一个还没开始的回合。已经在跑的不受影响，那种用 release。 */
  cancel(request: TurnRequest): boolean {
    const state = this.instances.get(request.instanceId);
    if (state === undefined) return false;
    const index = state.queued.indexOf(request.threadId);
    if (index === -1) return false;
    state.queued.splice(index, 1);
    return true;
  }

  /** 这个线程结束了（归档、删掉）：不管它在跑还是在排队，都从记账里拿掉。返回因此可以启动的回合。 */
  forget(threadId: string): TurnRequest[] {
    for (const state of this.instances.values()) {
      const queued = state.queued.indexOf(threadId);
      if (queued !== -1) state.queued.splice(queued, 1);
      const running = state.running.indexOf(threadId);
      if (running !== -1) state.running.splice(running, 1);
    }
    return this.drain();
  }

  /** 改一个实例的并发上限。调低时不打断已经在跑的，只是不再放新的；调高后返回因此可以启动的回合。 */
  setLimit(instanceId: string, limit: number): TurnRequest[] {
    assertLimit(limit);
    this.stateOf(instanceId).limit = limit;
    return this.drain(instanceId);
  }

  limit(instanceId: string): number {
    return this.instances.get(instanceId)?.limit ?? this.defaultLimit;
  }

  /**
   * 标记额度受限到什么时候（毫秒时间戳）；传 null 表示解除。
   * 解除之后返回因此可以启动的回合；已经在跑的不受影响。
   */
  markRateLimited(instanceId: string, until: number | null): TurnRequest[] {
    const state = this.stateOf(instanceId);
    state.rateLimitedUntil = until;
    return this.drain(instanceId);
  }

  /** 额度预计恢复的时刻；没有受限时是 null。 */
  rateLimitedUntil(instanceId: string): number | null {
    const state = this.instances.get(instanceId);
    if (state === undefined || state.rateLimitedUntil === null) return null;
    return this.limited(state, this.now()) ? state.rateLimitedUntil : null;
  }

  running(instanceId: string): readonly string[] {
    return [...(this.instances.get(instanceId)?.running ?? [])];
  }

  queued(instanceId: string): readonly string[] {
    return [...(this.instances.get(instanceId)?.queued ?? [])];
  }

  position(request: TurnRequest): 'running' | 'queued' | 'none' {
    const state = this.instances.get(request.instanceId);
    if (state === undefined) return 'none';
    if (state.running.includes(request.threadId)) return 'running';
    return state.queued.includes(request.threadId) ? 'queued' : 'none';
  }

  /** 每个实例的并发上限与额度恢复时刻，界面上说明原因时用。 */
  snapshot(): { instanceId: string; limit: number; running: number; queued: number; rateLimitedUntil: number | null }[] {
    return [...this.instances].map(([instanceId, state]) => ({
      instanceId,
      limit: state.limit,
      running: state.running.length,
      queued: state.queued.length,
      rateLimitedUntil: this.rateLimitedUntil(instanceId),
    }));
  }
}
