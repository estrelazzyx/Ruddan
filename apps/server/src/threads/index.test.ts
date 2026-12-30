import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Orchestrator } from '../orchestrator.ts';
import { Store } from '../store.ts';
import { openDb, scratch } from '../workspace/test-helpers.ts';
import { DEFAULT_IDLE_MS } from './idle.ts';
import { Threads } from './index.ts';
import type { EnqueueResult } from './queue.ts';

interface Kit {
  dir: string;
  db: ReturnType<typeof openDb>;
  threads: Threads;
  orchestrator: Orchestrator;
  advance(ms: number): void;
  cleanup(): void;
}

/** 线程模块加上内核真实的 Store 与编排器：线程本身还是由内核建，这里只验证两边接得上。 */
function setup(): Kit {
  const s = scratch('threads');
  const db = openDb(s.dir);
  let clock = 5000;
  const store = new Store(db);
  const threads = new Threads(db, { now: () => clock, setTimer: () => 1, clearTimer: () => {} });
  const orchestrator = new Orchestrator({
    store,
    hasDriver: () => true,
    resolveCommand: async (command) => ({ command, warning: null }),
    now: () => clock,
  });
  // cleanup 关的是 kit.db 而不是局部变量：有的测试会关掉再重新打开数据库。
  const kit: Kit = {
    dir: s.dir,
    db,
    threads,
    orchestrator,
    advance: (ms) => {
      clock += ms;
    },
    cleanup: () => void (kit.db.close(), s.cleanup()),
  };
  return kit;
}

async function createThread(t: Kit): Promise<string> {
  const receipt = await t.orchestrator.execute({
    commandId: 'create-1',
    type: 'thread.create',
    driverId: 'fake',
    command: ['/fake/agent'],
    cwd: t.dir,
  });
  assert.ok(receipt.ok, JSON.stringify(receipt));
  if (!receipt.ok || receipt.threadId === undefined) throw new Error('建线程失败');
  return receipt.threadId;
}

describe('线程元数据与事件流（FR-THR-04、08）', () => {
  it('FR-THR-04 置顶与取消置顶，重新打开数据库后仍然记得', () => {
    const t = setup();
    try {
      assert.equal(t.threads.isPinned('t1'), false);
      t.threads.setPinned('t1', true);
      t.threads.setPinned('t2', true);
      t.threads.setPinned('t2', false);
      assert.equal(t.threads.isPinned('t1'), true);
      assert.deepEqual(t.threads.listPinned(), ['t1']);
      t.db.close();
      t.db = openDb(t.dir);
      const reopened = new Threads(t.db, { setTimer: () => 1, clearTimer: () => {} });
      assert.equal(reopened.isPinned('t1'), true);
      assert.equal(reopened.isPinned('t2'), false);
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-04 重试：把最近送出的那条消息原样再排一次；重复点只排一次', () => {
    const t = setup();
    try {
      assert.equal(t.threads.retry('t1', 'retry-1'), null, '没有可重试的消息');

      const first: EnqueueResult = t.threads.followUp({ threadId: 't1', kind: 'queue', text: '重跑测试', messageKey: 'm1' });
      assert.ok(first.ok, JSON.stringify(first));
      assert.equal(t.threads.deliver('t1', { busy: false, waiting: false }, { steerWhileRunning: false }).length, 1);

      const retry: EnqueueResult | null = t.threads.retry('t1', 'retry-1');
      assert.ok(retry?.ok, JSON.stringify(retry));
      assert.deepEqual(
        t.threads.queue.pending('t1').map((message) => [message.messageKey, message.kind, message.text]),
        [['retry-1', 'queue', '重跑测试']],
      );
      const again: EnqueueResult | null = t.threads.retry('t1', 'retry-1');
      assert.ok(again?.ok && again.duplicate, JSON.stringify(again));
      assert.equal(t.threads.queue.pending('t1').length, 1);
      assert.equal(t.threads.retry('t2', 'retry-1'), null);
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-08 和内核的事件流接上：每提交一条事件就记下活动时刻，并据此判断能不能回收', async () => {
    const t = setup();
    try {
      // 这一行就是接线方式：订阅编排器已提交的事件，把时刻记到线程模块里。
      t.orchestrator.subscribe((event) => t.threads.touch(event.threadId, event.at));
      const threadId = await createThread(t);
      assert.equal(t.threads.lastActivity(threadId), 5000);

      t.advance(1234);
      t.orchestrator.recordProviderEvent(threadId, { type: 'text.delta', text: '你好' });
      assert.equal(t.threads.lastActivity(threadId), 6234);

      const snapshot = (): Parameters<Threads['reclaimIdle']>[0] => [
        {
          threadId,
          sessionAlive: true,
          busy: false,
          openRequests: 0,
          backgroundTasks: 0,
          pendingMessages: 0,
          holds: 0,
          lastActivityAt: t.threads.lastActivity(threadId),
        },
      ];
      assert.deepEqual(t.threads.reclaimIdle(snapshot()), [], '才活动过，不回收');
      t.advance(DEFAULT_IDLE_MS - 1);
      assert.deepEqual(t.threads.reclaimIdle(snapshot()), []);
      t.advance(1);
      assert.equal(t.threads.reclaimIdle(snapshot()).length, 1);
      // 有待审批时，再闲置也不回收
      t.advance(DEFAULT_IDLE_MS);
      assert.deepEqual(
        t.threads.reclaimIdle([{ ...snapshot()[0]!, openRequests: 1 }]),
        [],
      );
    } finally {
      t.cleanup();
    }
  });

  it('闲置时长可以在运行中改', () => {
    const t = setup();
    try {
      assert.deepEqual(t.threads.idlePolicy, { idleMs: DEFAULT_IDLE_MS });
      t.threads.setIdlePolicy(null);
      assert.deepEqual(t.threads.idlePolicy, { idleMs: null });
      t.threads.setIdlePolicy(10 * 60_000);
      assert.deepEqual(t.threads.idlePolicy, { idleMs: 10 * 60_000 });
      assert.throws(() => t.threads.setIdlePolicy(1000), RangeError);
      assert.deepEqual(t.threads.idlePolicy, { idleMs: 10 * 60_000 }, '不合法的值不生效');
    } finally {
      t.cleanup();
    }
  });
});
