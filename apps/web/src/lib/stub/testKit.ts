/**
 * 测试用的上下文与调度器。只给 `*.test.ts` 用，应用代码不要 import。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { StubContext, StubWorld, TransportEvent } from '../transport.ts';

export interface TestContext {
  ctx: StubContext;
  events: TransportEvent[];
  /** 固定的“现在”，需要时手动拨动。 */
  setNow(next: number): void;
}

export function createTestContext(world: StubWorld, now = 1_700_000_000_000): TestContext {
  const events: TransportEvent[] = [];
  let current = now;
  const ctx: StubContext = {
    world,
    push: (event) => {
      events.push(event);
    },
    now: () => current,
  };
  return { ctx, events, setNow: (next) => void (current = next) };
}

/** 立刻执行：回合脚本在一串微任务里跑完。 */
export function immediateSchedule(fn: () => void): unknown {
  fn();
  return undefined;
}

/** 永不执行：回合停在原地。 */
export function neverSchedule(): undefined {
  return undefined;
}

export interface ManualSchedule {
  schedule(fn: () => void, delayMs: number): unknown;
  /** 放行排队的下一步。 */
  fireOne(): Promise<void>;
  /** 放行所有已排队的步骤，直到没有新的为止。 */
  fireAll(): Promise<void>;
  /** 还有多少步在排队。 */
  queued(): number;
}

/** 手动放行：一步一步地看回合脚本做了什么。 */
export function createManualSchedule(): ManualSchedule {
  const queue: Array<() => void> = [];
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  return {
    schedule: (fn) => {
      queue.push(fn);
      return undefined;
    },
    fireOne: async () => {
      const fn = queue.shift();
      if (fn) fn();
      await tick();
    },
    fireAll: async () => {
      let guard = 0;
      while (queue.length > 0 && guard < 10_000) {
        guard += 1;
        const fn = queue.shift();
        if (fn) fn();
        await tick();
      }
    },
    queued: () => queue.length,
  };
}
