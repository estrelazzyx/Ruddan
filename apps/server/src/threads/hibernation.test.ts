import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDb, scratch } from '../workspace/test-helpers.ts';
import type { ThreadActivity } from './idle.ts';
import { Threads } from './index.ts';
import {
  DEFAULT_HIBERNATE_MS,
  DEFAULT_HIBERNATE_POLICY,
  Hibernator,
  MIN_HIBERNATE_MS,
  hibernateBlockers,
  hibernateDeadline,
  isHibernatable,
  normalizeHibernateMs,
  type HibernateContext,
} from './hibernation.ts';
import { THREADS_SCHEMA } from './schema.ts';

const AFTER = DEFAULT_HIBERNATE_MS;
const MINUTE = 60_000;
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

const context = (over: Partial<HibernateContext> = {}): HibernateContext => ({
  enabled: true,
  afterMs: AFTER,
  supportsResume: true,
  invisibleSince: 0,
  ...over,
});

interface Timer {
  delayMs: number;
  callback: () => void;
  cancelled: boolean;
}

interface Kit {
  db: ReturnType<typeof openDb>;
  threads: Threads;
  hibernator: Hibernator;
  now(): number;
  advance(ms: number): void;
  /** 与编排器一样：线程每有一次活动就记一笔（闲置回收与休眠都从这里读最近的活动）。 */
  touch(threadId: string, at: number): void;
  timers: Timer[];
  /** 触发所有还没被取消的定时器。 */
  fire(): void;
  live(): number;
  /** 仅有的那一个活着的定时器还要等多久触发。 */
  nextDelay(): number | null;
  cleanup(): void;
}

/** 假定时器：记下每一次安排，什么时候触发由测试说了算。默认把休眠打开、把驱动当成支持恢复，好测行为本身。 */
function setup(options: { enabled?: boolean; afterMs?: number; supportsResume?: (threadId: string) => boolean } = {}): Kit {
  const s = scratch('hibernate');
  const db = openDb(s.dir);
  let clock = 1000;
  const timers: Timer[] = [];
  const timerDeps = {
    now: (): number => clock,
    setTimer: (callback: () => void, delayMs: number): unknown => {
      timers.push({ delayMs, callback, cancelled: false });
      return timers.length;
    },
    clearTimer: (handle: unknown): void => {
      const timer = timers[Number(handle) - 1];
      if (timer !== undefined) timer.cancelled = true;
    },
  };
  const threads = new Threads(db, {
    ...timerDeps,
    idleMs: null,
    supportsResume: options.supportsResume ?? (() => true),
    hibernate: { enabled: options.enabled ?? true, ...(options.afterMs === undefined ? {} : { afterMs: options.afterMs }) },
  });
  const kit: Kit = {
    db,
    threads,
    hibernator: threads.hibernator,
    now: () => clock,
    advance: (ms) => {
      clock += ms;
    },
    touch: (threadId, at) => threads.touch(threadId, at),
    timers,
    fire: () => {
      for (const timer of timers.filter((item) => !item.cancelled)) {
        timer.cancelled = true;
        timer.callback();
      }
    },
    live: () => timers.filter((item) => !item.cancelled).length,
    nextDelay: () => {
      const alive = timers.filter((item) => !item.cancelled);
      return alive.length === 1 ? (alive[0]?.delayMs ?? null) : null;
    },
    cleanup: () => void (db.close(), s.cleanup()),
  };
  return kit;
}

/** 把 t1 休眠掉（它从启动起就没人在看，最后一次活动在 1000）。返回休眠的时刻。 */
function hibernate(kit: Kit): number {
  kit.hibernator.start(() => [activity({ lastActivityAt: 1000 })]);
  kit.advance(AFTER);
  assert.deepEqual(kit.hibernator.tick([activity({ lastActivityAt: 1000 })]).map((decision) => decision.threadId), ['t1']);
  return kit.now();
}

describe('会话休眠（FR-THR-13）', () => {
  it('FR-THR-13 默认关闭：不开就不会休眠任何人，也不开定时器', () => {
    const s = scratch('hibernate-off');
    const db = openDb(s.dir);
    try {
      db.ensureSchema('threads', THREADS_SCHEMA);
      const off = new Hibernator(db);
      assert.deepEqual(off.policyOf, { enabled: false, afterMs: AFTER });
      assert.deepEqual(DEFAULT_HIBERNATE_POLICY, { enabled: false, afterMs: AFTER });
      const timers: number[] = [];
      const counting = new Hibernator(db, { setTimer: () => (timers.push(1), timers.length), clearTimer: () => undefined });
      counting.start(() => [activity()]);
      assert.equal(timers.length, 0, '关着的时候没有可等的截止时刻');
      assert.equal(isHibernatable(activity(), context({ enabled: false }), DAY), false);
      assert.deepEqual(hibernateBlockers(activity(), context({ enabled: false }), DAY), ['会话休眠没有开启']);
    } finally {
      db.close();
      s.cleanup();
    }
  });

  it('FR-THR-13 只挑支持恢复会话的提供方：接不回来的会话不走这一条', () => {
    assert.equal(isHibernatable(activity(), context({ supportsResume: false }), DAY), false);
    assert.deepEqual(hibernateBlockers(activity(), context({ supportsResume: false }), DAY), ['这个提供方不支持恢复会话，停掉就接不回来']);
    assert.equal(hibernateDeadline(activity(), context({ supportsResume: false })), null);

    const t = setup({ supportsResume: () => false });
    try {
      t.hibernator.start(() => [activity({ lastActivityAt: t.now() })]);
      t.advance(DAY);
      assert.deepEqual(t.hibernator.tick([activity({ lastActivityAt: 1000 })]), []);
      assert.equal(t.live(), 0, '没有候选线程就没有定时器');
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-13 要没人看、而且空闲，两样都够久才休眠；计时从较晚的那一件开始', () => {
    assert.equal(isHibernatable(activity(), context({ invisibleSince: null }), DAY), false, '有人在看');
    assert.deepEqual(hibernateBlockers(activity(), context({ invisibleSince: null }), DAY), ['有人在看这个线程']);
    assert.equal(isHibernatable(activity(), context(), AFTER - 1), false, '差一毫秒也不行');
    assert.deepEqual(hibernateBlockers(activity(), context(), AFTER - 1), ['没人看且空闲的时间还不够久']);
    assert.equal(isHibernatable(activity(), context(), AFTER), true);
    assert.deepEqual(hibernateBlockers(activity(), context(), AFTER), []);

    // 离开之后线程又有了一次活动：从那次活动起重新等满。
    const later = 10 * MINUTE;
    assert.equal(isHibernatable(activity({ lastActivityAt: later }), context(), later + AFTER - 1), false);
    assert.equal(isHibernatable(activity({ lastActivityAt: later }), context(), later + AFTER), true);
    // 反过来：线程先空下来，人 10 分钟之后才走。从人走的那一刻起算。
    assert.equal(isHibernatable(activity({ lastActivityAt: 0 }), context({ invisibleSince: later }), later + AFTER - 1), false);
    assert.equal(isHibernatable(activity({ lastActivityAt: 0 }), context({ invisibleSince: later }), later + AFTER), true);
    assert.equal(hibernateDeadline(activity({ lastActivityAt: later }), context()), later + AFTER);
    assert.equal(hibernateDeadline(activity(), context({ invisibleSince: later })), later + AFTER);
    assert.equal(hibernateDeadline(activity(), context({ invisibleSince: null })), null);
  });

  it('FR-THR-13 与闲置回收同一串顾虑：回合在跑、有待审批、有后台任务、有消息没送、检查点没存完、不知道最近的活动，都不休眠', () => {
    const cases: Partial<ThreadActivity>[] = [
      { busy: true },
      { openRequests: 1 },
      { backgroundTasks: 2 },
      { pendingMessages: 3 },
      { holds: 1 },
      { sessionAlive: false },
      { lastActivityAt: null },
    ];
    for (const over of cases) {
      assert.equal(isHibernatable(activity(over), context(), DAY), false, JSON.stringify(over));
    }
    assert.deepEqual(hibernateBlockers(activity({ openRequests: 1, backgroundTasks: 2 }), context(), DAY), [
      '有 1 条待审批或待回答',
      '有 2 个后台任务在跑',
    ]);
    // 几样顾虑同时在：一次列全。
    assert.deepEqual(hibernateBlockers(activity({ busy: true }), context({ supportsResume: false, invisibleSince: null }), AFTER), [
      '回合进行中',
      '这个提供方不支持恢复会话，停掉就接不回来',
      '有人在看这个线程',
    ]);
  });

  it('FR-THR-13 记账：休眠的时刻与次数；休眠之后要有新活动才可能再次入选', () => {
    const t = setup();
    try {
      const h = t.hibernator;
      h.start(() => [activity({ lastActivityAt: 1000 })]);
      assert.equal(h.invisibleSince('t1'), 1000, '这个进程里从没人看过它：从第一次问起的那一刻算，不替它猜更早的时刻');
      assert.equal(h.isHibernated('t1'), false);
      t.advance(AFTER - 1);
      assert.deepEqual(h.tick([activity({ lastActivityAt: 1000 })]), [], '还没到时间');
      t.advance(1);
      assert.deepEqual(h.tick([activity({ lastActivityAt: 1000 })]), [
        { threadId: 't1', reason: 'invisible-idle', afterMs: AFTER, invisibleSince: 1000, hibernatedBefore: 0 },
      ]);
      assert.equal(h.isHibernated('t1'), true);
      t.advance(DAY);
      assert.deepEqual(h.tick([activity({ lastActivityAt: 1000 })]), [], '结束不了的时候不会反复入选');

      // 别处给它发了一条消息：有新活动之后又是候选，再等满一次就是第二次。
      const activeAt = 1000 + AFTER + 5 * MINUTE;
      t.touch('t1', activeAt + 1);
      t.advance(activeAt + AFTER - t.now());
      assert.equal(h.isHibernated('t1'), false, '休眠之后有过新活动，就不算休眠中了');
      assert.deepEqual(h.tick([activity({ lastActivityAt: activeAt + 1 })]), [], '差一毫秒');
      t.advance(1);
      assert.deepEqual(h.tick([activity({ lastActivityAt: activeAt + 1 })]), [
        { threadId: 't1', reason: 'invisible-idle', afterMs: AFTER, invisibleSince: 1000, hibernatedBefore: 1 },
      ]);
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-13 回到线程时恢复：一看就销掉休眠的记号，同一次休眠只恢复一次；已经有活着的会话就不重复接', () => {
    const t = setup();
    try {
      const h = t.hibernator;
      const at = hibernate(t);
      assert.deepEqual(h.wake('t1', { sessionAlive: false }), { threadId: 't1', reason: 'returned', hibernatedAt: at });
      assert.equal(h.isHibernated('t1'), false);
      assert.equal(h.wake('t1', { sessionAlive: false }), null, '只恢复一次');
      assert.equal(h.wake('no-such-thread', { sessionAlive: false }), null);

      // 休眠之后别处已经给它起了会话（有过新活动）：没什么可接的，记号照样销掉。
      const activeAt = at + MINUTE;
      t.touch('t1', activeAt);
      t.advance(MINUTE + AFTER);
      assert.equal(h.tick([activity({ lastActivityAt: activeAt })]).length, 1);
      assert.equal(h.wake('t1', { sessionAlive: true }), null);
      assert.equal(h.isHibernated('t1'), false);
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-13 谁在看：有一个人在看就算可见；最后一个也走了才开始计时；连接断开时一并摘掉', () => {
    const t = setup();
    try {
      const h = t.hibernator;
      assert.equal(h.unwatch('t1', 'a'), false, '本来就没人在看');
      h.watch('t1', 'a');
      assert.equal(h.isWatched('t1'), true);
      assert.equal(h.invisibleSince('t1'), null);
      h.watch('t1', 'b');
      t.advance(MINUTE);
      assert.equal(h.unwatch('t1', 'a'), true, '还有别人在看');
      assert.equal(h.invisibleSince('t1'), null, '还在看，不计时');
      h.watch('t2', 'b');
      t.advance(MINUTE);
      const leftAt = t.now();
      assert.equal(h.unwatch('t1', 'b'), false);
      assert.equal(h.invisibleSince('t1'), leftAt, '最后一个人走了，从这一刻起算');
      h.watch('t1', 'a');
      assert.equal(h.invisibleSince('t1'), null);
      h.watch('t3', 'a');
      t.advance(MINUTE);
      assert.deepEqual(h.unwatchAll('a'), ['t1', 't3']);
      assert.equal(h.isWatched('t1'), false);
      assert.equal(h.isWatched('t3'), false);
      assert.equal(h.isWatched('t2'), true, '别人的查看不受影响');
      assert.equal(h.invisibleSince('t1'), t.now(), '重新计时，不是接着上一次的算');
      assert.deepEqual(h.unwatchAll('nobody'), []);
      assert.deepEqual(h.unwatchAll('b'), ['t2']);
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-13 到最早的截止时刻才检查一次，不轮询；有人在看、没有候选、或者策略关掉时不开定时器', () => {
    const t = setup();
    try {
      const h = t.hibernator;
      const snapshot = (): ThreadActivity[] => [
        activity({ threadId: 't1', lastActivityAt: 1000 }),
        activity({ threadId: 't2', lastActivityAt: 1000 + 5 * MINUTE }),
      ];
      h.start(snapshot);
      assert.equal(t.live(), 1);
      assert.equal(t.nextDelay(), AFTER, '先等最早到期的那个');

      // 有人在看 t1：它不再是候选，下一个截止时刻是 t2 的。
      h.watch('t1', 'a');
      assert.equal(t.live(), 1);
      assert.equal(t.nextDelay(), 5 * MINUTE + AFTER);

      h.setPolicy({ enabled: false });
      assert.equal(t.live(), 0);
      h.setPolicy({ enabled: true });
      assert.equal(t.nextDelay(), 5 * MINUTE + AFTER, '重新打开之后等的还是 t2 的截止时刻');

      const decisions: string[][] = [];
      h.subscribe((batch) => decisions.push(batch.map((decision) => decision.threadId)));
      t.advance(5 * MINUTE + AFTER - 1);
      t.fire();
      assert.deepEqual(decisions, [], '差一毫秒也不休眠');
      assert.equal(t.nextDelay(), 1, '到点之后只再等剩下的那一毫秒');
      t.advance(1);
      t.fire();
      assert.deepEqual(decisions, [['t2']], '没人在看的那个休眠，有人在看的那个不动');
      assert.equal(h.isHibernated('t2'), true);
      assert.equal(h.isHibernated('t1'), false);
      assert.equal(t.live(), 0, '一个在看、一个已经休眠：没有候选了，不开定时器');

      h.stop();
      assert.equal(t.live(), 0);
      assert.equal(h.isWatched('t1'), false, '停下来之后不再记谁在看');
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-13 时长可配：短于下限或不是整数会被拒绝，原来的策略不变', () => {
    assert.equal(normalizeHibernateMs(MIN_HIBERNATE_MS), MIN_HIBERNATE_MS);
    for (const bad of [MIN_HIBERNATE_MS - 1, 1.5, 0, -1, 'x', undefined, DAY * 366]) {
      assert.throws(() => normalizeHibernateMs(bad), RangeError, String(bad));
    }
    const t = setup();
    try {
      t.hibernator.setPolicy({ afterMs: 2 * AFTER });
      assert.deepEqual(t.hibernator.policyOf, { enabled: true, afterMs: 2 * AFTER });
      assert.throws(() => t.hibernator.setPolicy({ afterMs: 0 }), RangeError);
      assert.deepEqual(t.hibernator.policyOf, { enabled: true, afterMs: 2 * AFTER }, '改坏了也不动原来的');
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-13 进程重启后不认上一回的休眠记号：那时没有会话活着，谈不上接回来；老数据库打开时自动补上两列', () => {
    const s = scratch('hibernate-restart');
    const db = openDb(s.dir);
    try {
      // 先按旧的表结构建库（只有第一条迁移），再由模块补上第二条。
      db.ensureSchema('threads', [THREADS_SCHEMA[0] ?? '']);
      const columns = (): string[] =>
        (db.raw.prepare('PRAGMA table_info(thread_meta)').all() as unknown as { name: string }[]).map((column) => column.name);
      assert.equal(columns().includes('hibernated_at'), false);

      const timers: number[] = [];
      const deps = {
        idleMs: null,
        now: () => 5000,
        setTimer: (): number => (timers.push(1), timers.length),
        clearTimer: (): void => undefined,
        supportsResume: (): boolean => true,
        hibernate: { enabled: true },
      };
      const first = new Threads(db, deps);
      first.hibernator.start(() => []);
      assert.equal(columns().includes('hibernated_at'), true, '迁移是追加的，原有数据不动');
      assert.equal(columns().includes('hibernated_count'), true);
      db.raw.prepare('INSERT INTO thread_meta (thread_id, hibernated_at) VALUES (?, ?)').run('t1', 4000);
      assert.equal(first.isHibernated('t1'), true);

      // 同一个库、新的进程：记号被清掉，不会凭上一回的休眠去起会话。
      const second = new Threads(db, deps);
      second.hibernator.start(() => []);
      assert.equal(second.isHibernated('t1'), false);
      assert.equal(second.wake('t1', { sessionAlive: false }), null);
      assert.equal(columns().filter((name) => name === 'hibernated_at').length, 1, '再开一次不会重复加列');
    } finally {
      db.close();
      s.cleanup();
    }
  });

  it('FR-THR-13 Threads 上的入口：不给“哪些驱动支持恢复”就谁也不休眠；给了才按线程算', () => {
    const s = scratch('hibernate-threads');
    const db = openDb(s.dir);
    try {
      const plain = new Threads(db, { idleMs: null });
      assert.deepEqual(plain.hibernatePolicy, { enabled: false, afterMs: AFTER });
      plain.setHibernatePolicy({ enabled: true });
      assert.deepEqual(plain.hibernateIdle([activity({ lastActivityAt: 0 })], DAY), [], '驱动一概不支持恢复：不替它冒险');
      assert.throws(() => plain.setHibernatePolicy({ afterMs: 10 }), RangeError);
      assert.deepEqual(plain.hibernatePolicy, { enabled: true, afterMs: AFTER });

      const picky = new Threads(db, { idleMs: null, supportsResume: (threadId) => threadId === 't-codex', hibernate: { enabled: true } });
      const t0 = 9000;
      const batch = [activity({ threadId: 't-codex', lastActivityAt: 0 }), activity({ threadId: 't-pty', lastActivityAt: 0 })];
      assert.deepEqual(picky.hibernateIdle(batch, t0), [], '从第一次看到它们起等满一个时长');
      assert.deepEqual(picky.hibernateIdle(batch, t0 + AFTER).map((decision) => decision.threadId), ['t-codex']);
      assert.equal(picky.isHibernated('t-codex'), true);
      assert.equal(picky.isHibernated('t-pty'), false);

      picky.watch('t-codex', 'conn-1');
      assert.equal(picky.isWatched('t-codex'), true);
      assert.deepEqual(picky.wake('t-codex', { sessionAlive: false }), { threadId: 't-codex', reason: 'returned', hibernatedAt: t0 + AFTER });
      assert.equal(picky.unwatch('t-codex', 'conn-1'), false);
      picky.watch('t-codex', 'conn-1');
      picky.watch('t-pty', 'conn-1');
      assert.deepEqual(picky.unwatchAll('conn-1'), ['t-codex', 't-pty']);
    } finally {
      db.close();
      s.cleanup();
    }
  });
});
