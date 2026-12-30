import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CronParseError } from './cron.ts';
import { Scheduler, computeDue, createMemoryStateStore, fireTimesBetween, validateSchedule } from './schedule.ts';
import type { DueRun, Schedule } from './schedule.ts';

const T0 = Date.UTC(2026, 11, 11, 9, 0, 0);
const MINUTE = 60_000;

function interval(overrides: Partial<Schedule> = {}): Schedule {
  return { id: 's1', prompt: '跑测试', environmentId: 'mac', startAt: T0, everyMs: MINUTE, ...overrides };
}

function outcome(fn: () => unknown): string {
  try {
    fn();
    return 'none';
  } catch (error) {
    return error instanceof CronParseError ? 'CronParseError' : (error as Error).constructor.name;
  }
}

test('FR-ORG-05 间隔与 cron 的触发时刻', () => {
  assert.deepEqual(fireTimesBetween(interval(), T0 - 1, T0 + 2 * MINUTE), [T0, T0 + MINUTE, T0 + 2 * MINUTE]);
  // 区间是「开区间到闭区间」：起点本身不算，终点算。
  assert.deepEqual(fireTimesBetween(interval(), T0, T0 + MINUTE), [T0 + MINUTE]);
  assert.deepEqual(fireTimesBetween(interval(), T0 + MINUTE, T0 + MINUTE), []);
  assert.deepEqual(fireTimesBetween(interval(), T0 - 3_600_000, T0 - 1), []);

  const cron = interval({ everyMs: undefined, cron: '*/15 * * * *' });
  assert.deepEqual(fireTimesBetween(cron, T0, T0 + 31 * MINUTE), [T0 + 15 * MINUTE, T0 + 30 * MINUTE]);
  // 时区只影响 cron。这份计划从更早的时候开始算。
  const shanghai = interval({
    everyMs: undefined,
    cron: '0 9 * * *',
    timeZone: 'Asia/Shanghai',
    startAt: Date.UTC(2026, 11, 10),
  });
  assert.deepEqual(
    fireTimesBetween(shanghai, Date.UTC(2026, 11, 11, 0, 30), Date.UTC(2026, 11, 12, 1, 0)),
    [Date.UTC(2026, 11, 11, 1, 0), Date.UTC(2026, 11, 12, 1, 0)],
  );
});

test('FR-ORG-05 错过的运行：skip 只运行还来得及的', () => {
  const schedule = interval({ graceMs: 10_000 });
  // 起点上已经过了 5 个触发点，最新一个在 5 秒前：只运行它。
  const due = computeDue(schedule, null, T0 + 4 * MINUTE + 5_000);
  assert.deepEqual(
    due.runs.map((run) => [run.scheduledAt - T0, run.kind, run.runId]),
    [[4 * MINUTE, 'scheduled', `s1:${T0 + 4 * MINUTE}`]],
  );
  assert.equal(due.dropped, 4);
  // 最新一个也过了宽限期：一个都不运行，错过的如实计数。
  assert.deepEqual(computeDue(schedule, null, T0 + 4 * MINUTE + 10_001), { runs: [], dropped: 5 });
  assert.deepEqual(computeDue(schedule, null, T0 + 4 * MINUTE + 10_000).runs.length, 1);
  // 上次运行之后又有一次准时的。
  assert.deepEqual(computeDue(schedule, T0 + 4 * MINUTE, T0 + 5 * MINUTE + 5_000).runs.map((run) => run.scheduledAt), [
    T0 + 5 * MINUTE,
  ]);
  assert.equal(computeDue(schedule, T0 + 5 * MINUTE, T0 + 5 * MINUTE + 5_000).runs.length, 0);
});

test('FR-ORG-05 错过的运行：runOnce 合并成一次补跑，catchUp 逐个补但有上限', () => {
  const once = computeDue(interval({ misfire: 'runOnce' }), null, T0 + 4 * MINUTE + 5_000);
  assert.deepEqual(
    once.runs.map((run) => [run.scheduledAt - T0, run.kind]),
    [[4 * MINUTE, 'catchUp']],
  );
  assert.equal(once.dropped, 4);
  // 只错过一次、而且准时，就是正常运行，不算补跑。
  assert.deepEqual(
    computeDue(interval({ misfire: 'runOnce' }), null, T0 + 5_000).runs.map((run) => [run.scheduledAt - T0, run.kind]),
    [[0, 'scheduled']],
  );

  const catchUp = computeDue(interval({ misfire: 'catchUp' }), null, T0 + 4 * MINUTE + 5_000);
  // 默认最多补 3 次：最新的那次按正常运行，之前的算补跑，更早的丢弃。
  assert.deepEqual(
    catchUp.runs.map((run) => [run.scheduledAt - T0, run.kind]),
    [
      [2 * MINUTE, 'catchUp'],
      [3 * MINUTE, 'catchUp'],
      [4 * MINUTE, 'scheduled'],
    ],
  );
  assert.equal(catchUp.dropped, 2);
  assert.deepEqual(
    computeDue(interval({ misfire: 'catchUp', maxCatchUp: 2 }), null, T0 + 4 * MINUTE + 5_000).runs.map((run) => run.scheduledAt - T0),
    [3 * MINUTE, 4 * MINUTE],
  );
  const all = computeDue(interval({ misfire: 'catchUp', maxCatchUp: 10 }), null, T0 + 4 * MINUTE + 5_000);
  assert.deepEqual(
    all.runs.map((run) => run.kind),
    ['catchUp', 'catchUp', 'catchUp', 'catchUp', 'scheduled'],
  );
  assert.equal(all.dropped, 0);
});

test('FR-ORG-05 停用的计划不运行；写得不合法的计划被拒', () => {
  assert.deepEqual(computeDue(interval({ enabled: false }), null, T0 + 9 * MINUTE), { runs: [], dropped: 0 });
  assert.equal(outcome(() => validateSchedule(interval({ environmentId: '' }))), 'TypeError');
  assert.equal(outcome(() => validateSchedule(interval({ cron: '0 9 * * *' }))), 'TypeError');
  assert.equal(outcome(() => validateSchedule(interval({ everyMs: undefined }))), 'TypeError');
  assert.equal(outcome(() => validateSchedule(interval({ everyMs: 0 }))), 'TypeError');
  assert.equal(outcome(() => validateSchedule(interval({ everyMs: undefined, cron: '99 * * * *' }))), 'CronParseError');
  assert.equal(outcome(() => validateSchedule(interval({ prompt: ' ' }))), 'TypeError');
  assert.equal(outcome(() => validateSchedule(interval())), 'none');
});

test('FR-ORG-05 调度器：到期的运行交给 onDue，同一个时刻不会重复派发', async () => {
  let now = T0 - 1;
  const delivered: DueRun[] = [];
  const store = createMemoryStateStore();
  const scheduler = new Scheduler({
    now: () => now,
    state: store,
    onDue: (run) => {
      delivered.push(run);
    },
  });
  scheduler.add(interval());
  assert.deepEqual(await scheduler.tick(), { dispatched: [], cancelled: [], dropped: 0 });
  now = T0 + 5_000;
  const first = await scheduler.tick();
  assert.equal(first.dispatched[0]?.runId, `s1:${T0}`);
  assert.equal((await scheduler.tick()).dispatched.length, 0);
  now = T0 + MINUTE + 5_000;
  const second = await scheduler.tick();
  assert.equal(second.dispatched[0]?.scheduledAt, T0 + MINUTE);
  assert.deepEqual(
    delivered.map((run) => [run.runId, run.scheduleId]),
    [
      [`s1:${T0}`, 's1'],
      [`s1:${T0 + MINUTE}`, 's1'],
    ],
  );
  assert.equal(store.getLastRun('s1'), T0 + MINUTE);
  // 拿掉之后不再派发。
  assert.equal(scheduler.remove('s1'), true);
  now = T0 + 2 * MINUTE;
  assert.equal((await scheduler.tick()).dispatched.length, 0);
  assert.throws(() => scheduler.add(interval({ environmentId: '' })), TypeError);
});

test('FR-ORG-05 预检：超时或不通过就取消这次运行，并说明原因', async () => {
  const cancelled: string[] = [];
  const never = new Scheduler({
    now: () => T0 + 5_000,
    precheck: () => new Promise<boolean>(() => {}),
    onDue: () => assert.fail('预检没有通过，不应该派发'),
    onCancelled: (run, _schedule, reason) => {
      cancelled.push(`${run.runId}:${reason}`);
    },
  });
  never.add(interval({ precheckTimeoutMs: 20 }));
  const timedOut = await never.tick();
  assert.deepEqual(timedOut.dispatched, []);
  assert.equal(timedOut.cancelled[0]?.reason, 'precheck-timeout');
  assert.deepEqual(cancelled, [`s1:${T0}:precheck-timeout`]);
  // 预检没过也记作「已经跑到这一次」，不会在下一次结算时再冒出来。
  assert.equal((await never.tick()).cancelled.length, 0);

  const precheck = (value: () => boolean | Promise<boolean>) =>
    new Scheduler({ now: () => T0 + 5_000, precheck: value, onDue: () => assert.fail('不应该派发') });
  const rejected = precheck(() => false);
  rejected.add(interval());
  assert.equal((await rejected.tick()).cancelled[0]?.reason, 'precheck-rejected');
  const threw = precheck(() => Promise.reject(new Error('环境连不上')));
  threw.add(interval());
  assert.equal((await threw.tick()).cancelled[0]?.reason, 'precheck-rejected');

  let passed = 0;
  const ok = new Scheduler({ now: () => T0 + 5_000, precheck: () => Promise.resolve(true), onDue: () => {
    passed += 1;
  } });
  ok.add(interval());
  assert.equal((await ok.tick()).dispatched.length, 1);
  assert.equal(passed, 1);
});

test('FR-ORG-05 定时结算：用注入的定时器，到点结算；stop 之后不再', async () => {
  let now = T0;
  const timers: (() => void)[] = [];
  let delivered = 0;
  const scheduler = new Scheduler({
    now: () => now,
    onDue: () => {
      delivered += 1;
    },
    setTimer: (fn) => {
      timers.push(fn);
      return fn;
    },
    clearTimer: () => {},
  });
  // 宽限期设成 1 毫秒：每次到点只结算恰好到期的那个，上一个算错过。
  scheduler.add(interval({ everyMs: 1000, graceMs: 1 }));
  scheduler.start(1000);
  scheduler.start(1000);
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 6; round += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  // start 的时候立刻结算一次：起点这一刻正好的那一次被派发。
  assert.equal(timers.length, 1);
  await settle();
  assert.equal(delivered, 1);
  now += 1000;
  timers.shift()?.();
  await settle();
  assert.equal(delivered, 2);
  assert.equal(timers.length, 1);
  now += 1000;
  timers.shift()?.();
  await settle();
  assert.equal(delivered, 3);

  scheduler.stop();
  now += 1000;
  timers.shift()?.();
  await settle();
  assert.equal(delivered, 3);
  assert.equal(timers.length, 0);
});
