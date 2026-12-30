/**
 * 给测试与演示用的小工具：假时钟与记录式的 Sink。
 * notify-core 自己的测试用它们；接进服务端的测试也可以用。
 */
import type { NotificationContent, NotificationRecord, Sink, TimerClearer, TimerSetter } from './types.ts';

export interface FakeClock {
  now(): number;
  /** 让已经排队的微任务跑完。 */
  flush(): Promise<void>;
  /** 快进：按到期顺序触发这段时间内到期的定时器，每触发一个先让微任务跑完。 */
  advance(ms: number): Promise<void>;
  pending(): number;
  setTimer: TimerSetter;
  clearTimer: TimerClearer;
}

interface Scheduled {
  at: number;
  callback: () => void;
  order: number;
}

export function createFakeClock(start = 1_760_000_000_000): FakeClock {
  let at = start;
  let order = 0;
  let nextHandle = 1;
  const timers = new Map<number, Scheduled>();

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
    flush: flushMicrotasks,
    async advance(ms) {
      const target = at + ms;
      for (;;) {
        const due = pick(target);
        if (due === null) break;
        timers.delete(due[0]);
        at = Math.max(at, due[1].at);
        due[1].callback();
        await flushMicrotasks();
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

async function flushMicrotasks(): Promise<void> {
  for (let round = 0; round < 50; round += 1) await Promise.resolve();
}

export interface RecordingSink extends Sink {
  /** 收到的内容，按顺序。 */
  readonly delivered: NotificationContent[];
  /** 接下来的这几次发送都失败（模拟推送服务一直不可用）。每调用一次多失败一次。 */
  failNext(message?: string): void;
  /** 每次收到内容时调用。 */
  onDeliver(listener: (content: NotificationContent) => void): void;
  /** 一共被调用了多少次（包括失败的）。 */
  calls(): number;
}

/** 把发来的内容都记下来的 Sink。 */
export function createRecordingSink(): RecordingSink {
  const delivered: NotificationContent[] = [];
  const listeners = new Set<(content: NotificationContent) => void>();
  let failures = 0;
  let failureMessage = '推送服务不可用';
  let calls = 0;
  return {
    name: 'recording',
    delivered,
    failNext(message = '推送服务不可用') {
      failureMessage = message;
      failures += 1;
    },
    onDeliver(listener) {
      listeners.add(listener);
    },
    calls: () => calls,
    async deliver(content) {
      calls += 1;
      if (failures > 0) {
        failures -= 1;
        throw new Error(failureMessage);
      }
      delivered.push(content);
      for (const listener of listeners) listener(content);
    },
  };
}

/** 测试里常用：按顺序取某一批记录的标识。 */
export function idsOf(records: readonly NotificationRecord[]): string[] {
  return records.map((record) => record.id);
}
