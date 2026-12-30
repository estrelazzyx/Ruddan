import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemorySeen } from './webhook.ts';
import { Scheduler } from './schedule.ts';

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
};

test('FR-ORG-06 去重记录会清理过期的，不会只增不减；还在保留期内的不动', () => {
  const seen = createMemorySeen();
  for (let index = 0; index < 3000; index += 1) seen.remember(`event-${index}`, 1_000);
  assert.equal(seen.has('event-7', 500), true);
  assert.equal(seen.size?.(), 3000);
  // 过了保留期再来请求：顺手把过期的清掉。
  assert.equal(seen.has('event-7', 5_000_000), false);
  assert.equal(seen.size?.(), 0);

  // 还在保留期内的不会被清。
  seen.remember('live', 5_200_000);
  for (let index = 0; index < 2000; index += 1) seen.remember(`burst-${index}`, 5_001_000);
  assert.equal(seen.has('anything', 5_000_050), false);
  assert.equal(seen.size?.(), 2001);
  // 离上一次清理还不到一分钟：先不扫，免得高峰期每次都全表扫。
  assert.equal(seen.has('anything', 5_030_000), false);
  assert.equal(seen.size?.(), 2001);
  assert.equal(seen.has('anything', 5_061_000), false);
  assert.equal(seen.size?.(), 1);
  assert.equal(seen.has('live', 5_061_000), true);
  assert.equal(seen.has('burst-0', 5_061_000), false);
  // 不到门槛就不扫：条数很少的时候没必要。
  const small = createMemorySeen();
  small.remember('a', 10);
  assert.equal(small.has('b', 1_000_000), false);
  assert.equal(small.size?.(), 1);
});

type Due = { scheduledAt: number };

function harness(onDue: (run: Due) => void | Promise<void>, onError?: (error: unknown) => void) {
  let now = 0;
  const timers: (() => void)[] = [];
  const cleared: unknown[] = [];
  const scheduler = new Scheduler({
    now: () => now,
    onDue,
    onError,
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: (handle) => {
      cleared.push(handle);
    },
  });
  scheduler.add({ id: 's', prompt: '跑一遍测试', environmentId: 'mac', startAt: 0, everyMs: 1000 });
  return {
    scheduler,
    timers,
    cleared,
    setNow: (at: number): void => {
      now = at;
    },
  };
}

test('FR-ORG-05 定时结算：上一轮没跑完就跳过这一次，两轮不会交错；错过的运行由后面的结算补上', async () => {
  const calls: number[] = [];
  let release: (() => void) | undefined;
  const { scheduler, timers, cleared, setNow } = harness((run) => {
    calls.push(run.scheduledAt);
    // 第一次派发挂起，模拟 onDue 很慢。
    return calls.length === 1 ? new Promise<void>((resolve) => {
      release = resolve;
    }) : undefined;
  });
  scheduler.start(1000);
  // start 的同时结算一次：第一次派发挂起了。
  await flush();
  assert.deepEqual(calls, [0]);
  // 挂起期间定时器又到点了：跳过，不会交错派发。
  setNow(1000);
  timers[0]?.();
  await flush();
  assert.deepEqual(calls, [0]);
  assert.equal(timers.length, 2);
  // 上一轮结束。
  release?.();
  await flush();
  // 下一次到点：从上次运行到现在的两次运行都补上。
  setNow(2000);
  timers[1]?.();
  await flush();
  assert.deepEqual(calls, [0, 1000, 2000]);
  scheduler.stop();
  assert.deepEqual(cleared, [3]);
  timers[2]?.();
  await flush();
  assert.deepEqual(calls, [0, 1000, 2000]);
});

test('FR-ORG-05 定时结算里出的错交给 onError，循环不停；没有 onError 时也不让进程崩', async () => {
  const errors: unknown[] = [];
  let attempts = 0;
  const { scheduler, timers, setNow } = harness(
    () => {
      attempts += 1;
      throw new Error('环境连不上');
    },
    (error) => {
      errors.push(error);
    },
  );
  scheduler.start(1000);
  await flush();
  assert.equal(attempts, 1);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /环境连不上/);
  // 循环还在：下一次到点还会结算（skip 策略下 60 秒内的运行都还算数）。
  setNow(1000);
  timers[0]?.();
  await flush();
  assert.equal(attempts, 2);
  assert.equal(errors.length, 2);
  scheduler.stop();

  // 没有 onError：错误被咽掉，不冒成未处理的拒绝。
  const bare = harness(() => {
    throw new Error('boom');
  });
  bare.scheduler.start(1000);
  await flush();
  bare.scheduler.stop();
});
