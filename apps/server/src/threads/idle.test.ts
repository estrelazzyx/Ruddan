import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDb, scratch } from '../workspace/test-helpers.ts';
import {
  DEFAULT_IDLE_MS,
  IdleReclaimer,
  isReclaimable,
  normalizeIdleMs,
  reclaimBlockers,
  MIN_IDLE_MS,
  type ThreadActivity,
} from './idle.ts';
import { THREADS_SCHEMA } from './schema.ts';

const IDLE = DEFAULT_IDLE_MS;
const DAY = 86_400_000;

const activity = (over: Partial<ThreadActivity> = {}): ThreadActivity => ({
  threadId: 't1',
  sessionAlive: true,
  busy: false,
  openRequests: 0,
  backgroundTasks: 0,
  pendingMessages: 0,
  holds: 0,
  lastActivityAt: 0,
  ...over,
});

interface Timer {
  delayMs: number;
  callback: () => void;
  cancelled: boolean;
}

interface Kit {
  db: ReturnType<typeof openDb>;
  reclaimer: IdleReclaimer;
  now(): number;
  advance(ms: number): void;
  timers: Timer[];
  /** 触发所有还没被取消的定时器。 */
  fire(): void;
  live(): number;
  cleanup(): void;
}

/** 假定时器：记下每一次安排，什么时候触发由测试说了算。 */
function setup(options: { idleMs?: number | null } = {}): Kit {
  const s = scratch('idle');
  const db = openDb(s.dir);
  db.ensureSchema('threads', THREADS_SCHEMA);
  let clock = 1000;
  const timers: Timer[] = [];
  const kit: Kit = {
    db,
    reclaimer: null as unknown as IdleReclaimer,
    now: () => clock,
    advance: (ms) => {
      clock += ms;
    },
    timers,
    fire: () => {
      for (const timer of timers.filter((item) => !item.cancelled)) {
        timer.cancelled = true;
        timer.callback();
      }
    },
    live: () => timers.filter((item) => !item.cancelled).length,
    cleanup: () => void (db.close(), s.cleanup()),
  };
  kit.reclaimer = new IdleReclaimer(db, {
    now: kit.now,
    setTimer: (callback, delayMs) => {
      timers.push({ delayMs, callback, cancelled: false });
      return timers.length;
    },
    clearTimer: (handle) => {
      const timer = timers[Number(handle) - 1];
      if (timer !== undefined) timer.cancelled = true;
    },
    ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
  });
  return kit;
}

describe('闲置回收（FR-THR-08）', () => {
  it('闲置够了才回收：有后台任务、待审批、待送消息、回合进行中、检查点没存完时都不回收', () => {
    assert.equal(isReclaimable(activity(), IDLE, IDLE), true);
    assert.equal(isReclaimable(activity(), IDLE - 1, IDLE), false, '差一毫秒也不行');
    assert.equal(isReclaimable(activity({ backgroundTasks: 1 }), DAY, IDLE), false);
    assert.equal(isReclaimable(activity({ openRequests: 2 }), DAY, IDLE), false);
    assert.equal(isReclaimable(activity({ pendingMessages: 1 }), DAY, IDLE), false);
    assert.equal(isReclaimable(activity({ holds: 1 }), DAY, IDLE), false);
    assert.equal(isReclaimable(activity({ busy: true }), DAY, IDLE), false);
    assert.equal(isReclaimable(activity({ sessionAlive: false }), DAY, IDLE), false, '本来就没有会话');
    assert.equal(isReclaimable(activity({ lastActivityAt: null }), DAY, IDLE), false, '不知道最近一次活动，就不动它');
    assert.equal(isReclaimable(activity(), DAY, null), false, '关掉回收');
    assert.deepEqual(reclaimBlockers(activity({ openRequests: 1, backgroundTasks: 2 })), ['有 1 条待审批或待回答', '有 2 个后台任务在跑']);
    assert.deepEqual(reclaimBlockers(activity({ holds: 1, busy: true, pendingMessages: 3 })), [
      '回合进行中',
      '有 3 条消息等着送出',
      '检查点还没存完',
    ]);
    assert.deepEqual(reclaimBlockers(activity()), []);
  });

  it('时长可配：短于下限或不是整数会被拒绝；null 表示不回收', () => {
    assert.equal(normalizeIdleMs(MIN_IDLE_MS), MIN_IDLE_MS);
    assert.equal(normalizeIdleMs(null), null);
    for (const bad of [MIN_IDLE_MS - 1, 1.5, 0, -1, 'x', undefined, DAY * 366]) {
      assert.throws(() => normalizeIdleMs(bad), RangeError, String(bad));
    }
    const off = setup({ idleMs: null });
    try {
      assert.deepEqual(off.reclaimer.policy, { idleMs: null });
      assert.deepEqual(off.reclaimer.tick([activity()], DAY), []);
    } finally {
      off.cleanup();
    }
  });

  it('记账：回收次数累加；回收之后要有新的活动才可能再次入选', () => {
    const t = setup();
    try {
      t.reclaimer.touch('t1', 100);
      assert.equal(t.reclaimer.lastActivity('t1'), 100);
      assert.deepEqual(t.reclaimer.tick([activity({ lastActivityAt: 100 })], 100 + IDLE - 1), [], '还没到时间');
      assert.deepEqual(t.reclaimer.tick([activity({ lastActivityAt: 100 })], 100 + IDLE), [
        { threadId: 't1', reason: 'idle-timeout', idleMs: IDLE, reclaimedBefore: 0 },
      ]);
      assert.equal(t.reclaimer.reclaimedCount('t1'), 1);
      assert.deepEqual(t.reclaimer.tick([activity({ lastActivityAt: 100 })], 100 + DAY), [], '结束不了的时候不会反复入选');

      const activeAgain = 100 + IDLE + 5000;
      t.reclaimer.touch('t1', activeAgain - 10_000);
      t.reclaimer.touch('t1', activeAgain);
      assert.equal(t.reclaimer.lastActivity('t1'), activeAgain, '活动时刻只往前走');
      const second = t.reclaimer.tick([activity({ lastActivityAt: activeAgain })], activeAgain + IDLE);
      assert.equal(second.length, 1);
      assert.equal(second[0]?.reclaimedBefore, 1);
      assert.equal(t.reclaimer.reclaimedCount('t1'), 2);
      assert.equal(t.reclaimer.reclaimedCount('t2'), 0);
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-08 这一行已经被别的记账先建出来、最近的活动还是空的时候，第一次活动也记得上', () => {
    const t = setup();
    try {
      // 置顶、休眠的次数都会先建出这一行；那时还没有任何活动。
      t.db.raw.prepare('INSERT INTO thread_meta (thread_id, pinned) VALUES (?, 1)').run('t1');
      assert.equal(t.reclaimer.lastActivity('t1'), null);
      t.reclaimer.touch('t1', 500);
      // SQLite 的 MAX 碰到 NULL 结果也是 NULL：直接拿它比，这一次活动就悄悄丢了，线程永远“不知道最近一次活动”。
      assert.equal(t.reclaimer.lastActivity('t1'), 500);
      assert.equal(isReclaimable(activity({ lastActivityAt: t.reclaimer.lastActivity('t1') }), 500 + IDLE, IDLE), true);
      t.reclaimer.touch('t1', 200);
      assert.equal(t.reclaimer.lastActivity('t1'), 500, '只往前走');
      assert.equal(t.db.raw.prepare('SELECT pinned FROM thread_meta WHERE thread_id = ?').get('t1')?.pinned, 1, '别的记账不受影响');
    } finally {
      t.cleanup();
    }
  });

  it('订阅者在记账提交之后才被通知，所以在里面可以再开事务', () => {
    const t = setup();
    try {
      t.db.raw.prepare('CREATE TABLE seen (thread_id TEXT NOT NULL)').run();
      const seen: string[] = [];
      t.reclaimer.subscribe((decisions) => {
        for (const decision of decisions) {
          t.db.transaction(() => t.db.raw.prepare('INSERT INTO seen (thread_id) VALUES (?)').run(decision.threadId));
          seen.push(decision.threadId);
        }
      });
      t.reclaimer.touch('t1', 0);
      t.reclaimer.tick([activity({ lastActivityAt: 0 })], IDLE);
      assert.deepEqual(seen, ['t1']);
      assert.equal((t.db.raw.prepare('SELECT COUNT(*) AS n FROM seen').get() as { n: number }).n, 1);
    } finally {
      t.cleanup();
    }
  });

  it('到最早的截止时刻才检查一次，不轮询；有 blocker 的线程不参与计时', () => {
    const t = setup();
    try {
      let current: ThreadActivity[] = [];
      t.reclaimer.start(() => current);
      assert.equal(t.live(), 0, '没有候选线程时不开定时器');

      current = [activity({ threadId: 't1', lastActivityAt: 500 })];
      t.reclaimer.touch('t1', 500);
      assert.equal(t.live(), 1);
      assert.equal(t.timers[0]?.delayMs, 500 + IDLE - 1000);

      // 另一个线程的截止时刻更早：始终只有一个定时器，按最早的算
      current = [...current, activity({ threadId: 't2', lastActivityAt: 300 })];
      t.reclaimer.touch('t2', 300);
      assert.equal(t.live(), 1);
      assert.equal(t.timers.at(-1)?.delayMs, 300 + IDLE - 1000);
      assert.equal(t.timers[0]?.cancelled, true);

      // t1 在等人回答，不算候选；t2 的截止时刻不受影响
      current = [
        activity({ threadId: 't1', lastActivityAt: 600, openRequests: 1 }),
        activity({ threadId: 't2', lastActivityAt: 300 }),
      ];
      t.reclaimer.touch('t1', 600);
      assert.equal(t.live(), 1);
      assert.equal(t.timers.at(-1)?.delayMs, 300 + IDLE - 1000);

      // 改时长会重新安排
      t.reclaimer.setPolicy(2 * IDLE);
      assert.equal(t.timers.at(-1)?.delayMs, 300 + 2 * IDLE - 1000);
      t.reclaimer.setPolicy(null);
      assert.equal(t.live(), 0, '关掉回收就不留定时器');

      t.reclaimer.setPolicy(IDLE);
      assert.equal(t.live(), 1);
      t.reclaimer.stop();
      assert.equal(t.live(), 0, '停下来之后不再有定时器');
    } finally {
      t.cleanup();
    }
  });

  it('定时器到点时真的回收；回收之后没有新活动就不再安排，有新活动才重新计时', () => {
    const t = setup();
    try {
      const snapshot = (): ThreadActivity[] => [activity({ lastActivityAt: t.reclaimer.lastActivity('t1') })];
      const seen: string[] = [];
      t.reclaimer.subscribe((decisions) => seen.push(...decisions.map((decision) => decision.threadId)));
      t.reclaimer.start(snapshot);
      t.reclaimer.touch('t1', 500);
      assert.equal(t.live(), 1);

      // 时间走到截止时刻，定时器触发
      t.advance(500 + IDLE - 1000);
      t.fire();
      assert.deepEqual(seen, ['t1']);
      assert.equal(t.live(), 0, '没有新的活动，不再安排');

      // 新的活动到来：从这一刻重新计时（与回收不在同一毫秒）
      t.advance(1000);
      const activeAt = t.now();
      t.reclaimer.touch('t1', activeAt);
      assert.equal(t.live(), 1);
      assert.equal(t.timers.at(-1)?.delayMs, IDLE);

      t.advance(IDLE);
      t.fire();
      assert.deepEqual(seen, ['t1', 't1']);
    } finally {
      t.cleanup();
    }
  });
});
