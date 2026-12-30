import type { TimerClearer, TimerSetter } from './types.ts';

interface Scheduled {
  at: number;
  callback: () => void;
  order: number;
}

/** 假时钟：定时器不真跑，由测试快进触发。测试里不用真等，退避与超时都能精确断言。 */
export interface FakeClock {
  now(): number;
  /** 让已经排队的微任务跑完（拨号、握手、帧投递都是微任务）。 */
  flush(): Promise<void>;
  /**
   * 快进：按到期顺序触发这段时间内到期的定时器；每触发一个，先让微任务跑完再继续，
   * 所以回调里再排的定时器如果也落在这段时间内，同样会被触发。
   */
  advance(ms: number): Promise<void>;
  /** 还有多少个定时器在排队。 */
  pending(): number;
  setTimer: TimerSetter;
  clearTimer: TimerClearer;
}

export function createFakeClock(start = 1_760_000_000_000): FakeClock {
  let at = start;
  let order = 0;
  let nextHandle = 1;
  const timers = new Map<number, Scheduled>();

  const flush = async (): Promise<void> => {
    for (let round = 0; round < 50; round += 1) await Promise.resolve();
  };

  const pick = (limit: number): [number, Scheduled] | null => {
    let found: [number, Scheduled] | null = null;
    for (const entry of timers) {
      if (entry[1].at > limit) continue;
      if (found === null || entry[1].at < found[1].at || (entry[1].at === found[1].at && entry[1].order < found[1].order)) {
        found = entry;
      }
    }
    return found;
  };

  return {
    now: () => at,
    flush,
    async advance(ms) {
      const target = at + ms;
      for (;;) {
        const due = pick(target);
        if (due === null) break;
        timers.delete(due[0]);
        at = Math.max(at, due[1].at);
        due[1].callback();
        await flush();
      }
      at = target;
    },
    pending: () => timers.size,
    setTimer: (callback, ms) => {
      const handle = nextHandle;
      nextHandle += 1;
      timers.set(handle, { at: at + Math.max(0, ms), callback, order });
      order += 1;
      return handle;
    },
    clearTimer: (handle) => {
      if (typeof handle === 'number') timers.delete(handle);
    },
  };
}
