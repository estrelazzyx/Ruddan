import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createNotificationEngine } from './engine.ts';
import { createMemoryQueue } from './queue-memory.ts';
import { createFakeClock, createRecordingSink } from './testing.ts';
import type {
  NotificationKind,
  NotificationRecord,
  NotificationSettingsPatch,
  Signal,
} from './types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TZ = 'Asia/Shanghai';
/** 2026-12-12 中午 12:00（上海），不在免打扰时段里。 */
const NOON = Date.UTC(2026, 11, 12, 4, 0, 0);
/** 2026-12-12 晚上 23:00（上海）。 */
const NIGHT = Date.UTC(2026, 11, 12, 15, 0, 0);

let counter = 0;

/** 造一条信号。审批与提问带请求标识与待办标识；正文里故意放上能认出来的内容。 */
function sig(kind: NotificationKind, threadId = 't1', at = NOON): Signal {
  counter += 1;
  const requestId = kind === 'approval' || kind === 'question' ? `req-${counter}` : null;
  return {
    kind,
    key: `${kind}:${threadId}:${requestId ?? counter}`,
    threadId,
    itemId: requestId === null ? null : `inbox-${counter}`,
    requestId,
    at,
    environmentId: 'env-1',
    threadTitle: `修复登录超时（${threadId}）`,
    projectRoot: `/Users/me/${threadId}`,
    summary: `想执行 npm test #${counter}`,
  };
}

function harness(
  options: {
    settings?: NotificationSettingsPatch;
    start?: number;
    mergeWindowMs?: number;
    catchUpMaxAgeMs?: number;
    urgentKinds?: readonly NotificationKind[];
  } = {},
) {
  const clock = createFakeClock(options.start ?? NOON);
  const queue = createMemoryQueue();
  const sink = createRecordingSink();
  const errors: unknown[] = [];
  const engine = createNotificationEngine({
    queue,
    sink,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    timeZone: TZ,
    settings: options.settings,
    mergeWindowMs: options.mergeWindowMs,
    catchUpMaxAgeMs: options.catchUpMaxAgeMs,
    urgentKinds: options.urgentKinds,
  });
  engine.onError((error) => {
    errors.push(error);
  });
  return { clock, queue, sink, engine, errors };
}

function stored(record: Partial<NotificationRecord> & Pick<NotificationRecord, 'id' | 'kind' | 'threadId'>): NotificationRecord {
  return {
    itemId: null,
    requestId: null,
    environmentId: 'env-1',
    at: NOON,
    threadTitle: '修复登录超时',
    projectRoot: '/Users/me/app',
    summary: '想执行 npm test',
    state: 'pending',
    stateChangedAt: NOON,
    deliveredAt: null,
    revision: 0,
    ...record,
  };
}

describe('触发与合并（FR-NTF-01、09）', () => {
  it('审批与提问的第一条立刻发出，不等合并窗口；内容直达那条待办', async () => {
    const h = harness();
    const signal = sig('approval');
    assert.equal(h.engine.ingest(signal), 'queued');
    // 没有任何定时器到期，只跑了微任务：发出去了。
    await h.clock.flush();
    assert.equal(h.sink.delivered.length, 1);
    const content = h.sink.delivered[0];
    assert.equal(content?.kind, 'approval');
    assert.equal(content?.count, 1);
    assert.equal(content?.body, '需要你审批');
    assert.deepEqual(content?.target, { threadId: 't1', itemId: signal.itemId, environmentId: 'env-1' });
    // 窗口仍然开着，接住接下来的同类。
    assert.deepEqual(h.engine.openBatches(), [{ kind: 'approval', count: 1, closesAt: NOON + MINUTE }]);
    h.engine.dispose();
  });

  it('一分钟内 5 个线程先后就绪：只收到一条合并通知（验收）', async () => {
    const h = harness();
    for (const thread of ['a', 'b', 'c', 'd', 'e']) {
      h.engine.ingest(sig('ready', thread, h.clock.now()));
      await h.clock.advance(10_000);
    }
    assert.equal(h.sink.delivered.length, 0, '窗口还没结束，就绪类不逐条发');
    await h.clock.advance(MINUTE);
    assert.equal(h.sink.delivered.length, 1);
    assert.equal(h.sink.delivered[0]?.title, '5 个线程已就绪');
    assert.equal(h.sink.delivered[0]?.count, 5);
    assert.equal(h.sink.delivered[0]?.target, null);
    h.engine.dispose();
  });

  it('一分钟内 4 条审批：第一条立刻发，其余三条在窗口结束时合成一条，一共两条', async () => {
    const h = harness();
    for (const thread of ['a', 'b', 'c', 'd']) {
      h.engine.ingest(sig('approval', thread, h.clock.now()));
      await h.clock.advance(10_000);
    }
    assert.equal(h.sink.delivered.length, 1);
    await h.clock.advance(MINUTE);
    assert.equal(h.sink.delivered.length, 2);
    assert.equal(h.sink.delivered[1]?.count, 3);
    assert.equal(h.sink.delivered[1]?.title, '3 项需要你审批');
    // 两条通知覆盖四条记录，一条不漏。
    assert.equal(h.engine.pending().length, 4);
    h.engine.dispose();
  });

  it('不同类不混在一起合并', async () => {
    const h = harness();
    h.engine.ingest(sig('approval'));
    h.engine.ingest(sig('question', 't2'));
    await h.clock.flush();
    assert.equal(h.sink.delivered.length, 2);
    assert.deepEqual(h.sink.delivered.map((content) => content.kind), ['approval', 'question']);
    h.engine.dispose();
  });

  it('同一件事重发不重复打扰：断线重放、两个来源各报一次，都只算一条（FR-NTF-06）', async () => {
    const h = harness();
    const signal = sig('question');
    assert.equal(h.engine.ingest(signal), 'queued');
    assert.equal(h.engine.ingest({ ...signal }), 'duplicate');
    assert.equal(h.engine.ingest({ ...signal, at: signal.at + 5_000 }), 'duplicate');
    assert.equal(h.engine.pending().length, 1);
    await h.clock.advance(MINUTE);
    assert.equal(h.sink.delivered.length, 1);
    h.engine.dispose();
  });

  it('窗口结束前已经办完的不再提醒：可能在别的设备上已经答复了', async () => {
    const h = harness();
    h.engine.ingest(sig('approval', 'a'));
    const second = sig('approval', 'b');
    h.engine.ingest(second);
    await h.clock.flush();
    assert.equal(h.sink.delivered.length, 1);
    if (second.requestId === null) throw new Error('审批应当带请求标识');
    assert.equal(h.engine.resolve({ threadId: 'b', requestIds: [second.requestId] }), 1);
    await h.clock.advance(MINUTE);
    // 只有一条：第二条办完了，窗口结束时没有还欠动作的记录。
    assert.equal(h.sink.delivered.length, 1);
    h.engine.dispose();
  });

  it('发送还没完成时事情就办完了：送达时间照记，但不会把「已解决」改回去', async () => {
    const h = harness();
    const signal = sig('approval');
    h.engine.ingest(signal);
    // sink 还没返回（微任务还没跑），用户已经在桌面上答复了。
    if (signal.requestId === null) throw new Error('审批应当带请求标识');
    assert.equal(h.engine.resolve({ threadId: 't1', requestIds: [signal.requestId] }), 1);
    await h.clock.flush();
    assert.equal(h.sink.delivered.length, 1);
    const record = h.queue.get(signal.key);
    assert.equal(record?.state, 'resolved', '发送完成不得覆盖期间的状态变化');
    assert.equal(record?.deliveredAt, NOON);
    assert.equal(h.engine.pending().length, 0);
    h.engine.dispose();
  });

  it('合并窗口可以按需要调整', async () => {
    const h = harness({ mergeWindowMs: 5_000 });
    h.engine.ingest(sig('ready', 'a'));
    await h.clock.advance(4_999);
    h.engine.ingest(sig('ready', 'b', h.clock.now()));
    await h.clock.advance(1);
    assert.equal(h.sink.delivered.length, 1);
    assert.equal(h.sink.delivered[0]?.count, 2);
    h.engine.dispose();
  });
});

describe('开关（FR-NTF-01、08）', () => {
  it('按类型关掉：不通知，也不进队列', () => {
    const h = harness();
    h.engine.update({ kinds: { ready: false } });
    assert.equal(h.engine.ingest(sig('ready')), 'kind_off');
    assert.equal(h.engine.pending().length, 0);
    assert.equal(h.engine.openBatches().length, 0);
    // 其他类别照常。
    assert.equal(h.engine.ingest(sig('failed')), 'queued');
    assert.equal(h.engine.settings().kinds.ready, false);
    h.engine.dispose();
  });

  it('总开关关掉：什么都不进队列', () => {
    const h = harness({ settings: { enabled: false } });
    assert.equal(h.engine.ingest(sig('approval')), 'disabled');
    assert.equal(h.engine.pending().length, 0);
    h.engine.update({ enabled: true });
    assert.equal(h.engine.ingest(sig('approval')), 'queued');
    h.engine.dispose();
  });

  it('主机上一键关闭：正在合并的窗口直接作废，之后不再发出；队列原样保留', async () => {
    const h = harness();
    h.engine.ingest(sig('ready', 'a'));
    h.engine.ingest(sig('ready', 'b'));
    h.engine.update({ enabled: false });
    assert.equal(h.engine.openBatches().length, 0);
    assert.equal(h.clock.pending(), 0, '不留下定时器');
    await h.clock.advance(10 * MINUTE);
    assert.equal(h.sink.delivered.length, 0);
    assert.equal(h.engine.pending().length, 2);
    h.engine.dispose();
  });
});

describe('隐私模式（FR-NTF-08）', () => {
  const secrets = ['修复登录超时', '/Users/me/t1', 'npm test'];

  it('发出去的只有通用内容；正文留在主机的队列里，解锁后按游标来取', async () => {
    const h = harness({ settings: { privacyMode: true } });
    const signal = sig('approval');
    h.engine.ingest(signal);
    await h.clock.flush();
    const content = h.sink.delivered[0];
    assert.ok(content !== undefined);
    assert.equal(content.generic, true);
    assert.equal(content.title, 'Ruddan');
    assert.equal(content.body, '有一个待审批');
    assert.equal(content.target, null);
    const serialized = JSON.stringify(content);
    for (const secret of secrets) {
      assert.equal(serialized.includes(secret), false, `隐私模式的通知里出现了：${secret}`);
    }
    // 解锁之后：客户端用对账游标从队列里取到正文。
    const page = h.engine.list({ after: content.afterCursor });
    assert.equal(page.records[0]?.id, signal.key);
    assert.equal(page.records[0]?.threadTitle, signal.threadTitle);
    h.engine.dispose();
  });

  it('以发出那一刻的设置为准：窗口关掉前打开隐私模式，合并的那条也是通用内容', async () => {
    const h = harness();
    h.engine.ingest(sig('ready', 'a'));
    h.engine.ingest(sig('ready', 'b'));
    h.engine.update({ privacyMode: true });
    await h.clock.advance(MINUTE);
    const content = h.sink.delivered[0];
    assert.equal(content?.generic, true);
    assert.equal(content?.body, '有 2 个线程已就绪');
    const serialized = JSON.stringify(content);
    for (const secret of secrets) {
      assert.equal(serialized.includes(secret), false);
    }
    h.engine.dispose();
  });
});

describe('免打扰（FR-NTF-06）', () => {
  const night = { enabled: true, start: '22:00', end: '08:00' };

  it('免打扰期间不出声：窗口顺延到早上八点，届时合成一条；连审批的第一条也不立刻发', async () => {
    const h = harness({ settings: { quietHours: night }, start: NIGHT });
    h.engine.ingest(sig('approval', 'a', NIGHT));
    await h.clock.flush();
    assert.equal(h.sink.delivered.length, 0);
    // 窗口先按正常时间到期（零点之前），到期时还在免打扰里，于是顺延到 08:00。
    await h.clock.advance(MINUTE);
    assert.equal(h.sink.delivered.length, 0);
    assert.equal(h.engine.openBatches()[0]?.closesAt, NIGHT + 9 * HOUR);
    // 顺延期间又来一条，仍然并进同一个窗口。
    h.engine.ingest(sig('approval', 'b', h.clock.now()));
    await h.clock.advance(9 * HOUR - MINUTE - 1);
    assert.equal(h.sink.delivered.length, 0);
    await h.clock.advance(1);
    assert.equal(h.sink.delivered.length, 1);
    assert.equal(h.sink.delivered[0]?.count, 2);
    assert.equal(h.sink.delivered[0]?.title, '2 项需要你审批');
    h.engine.dispose();
  });

  it('免打扰之外的时段照常', async () => {
    const h = harness({ settings: { quietHours: night } });
    h.engine.ingest(sig('approval'));
    await h.clock.flush();
    assert.equal(h.sink.delivered.length, 1);
    h.engine.dispose();
  });

  it('提前结束免打扰时立刻发出到期的未读提醒，已读项保留在队列中', async () => {
    const h = harness({ settings: { quietHours: night, kinds: { failed: false } }, start: NIGHT });
    const seen = sig('approval', 'a', NIGHT);
    h.engine.ingest(seen);
    h.engine.ingest(sig('approval', 'b', NIGHT));
    await h.clock.advance(MINUTE);
    h.engine.acknowledge([seen.key]);
    h.engine.update({ quietHours: { enabled: false }, kinds: { quota: false } });
    await h.clock.flush();
    assert.equal(h.engine.settings().quietHours.end, night.end);
    assert.equal(h.engine.settings().kinds.failed, false);
    assert.deepEqual(h.sink.delivered.map(content => content.count), [1]);
    assert.equal(h.engine.pending().length, 2);
    assert.equal(await h.engine.catchUp(), 0);
    await h.clock.advance(9 * HOUR);
    assert.equal(h.sink.delivered.length, 1);
    h.engine.dispose();
  });
});

describe('可补拉的队列（FR-NTF-10、11）', () => {
  it('横幅只是提醒：发不出去、或者根本没有接收方，队列里仍然全都有', () => {
    const queue = createMemoryQueue();
    const engine = createNotificationEngine({ queue, now: () => NOON, setTimer: () => 1, clearTimer: () => {} });
    for (const thread of ['a', 'b', 'c']) engine.ingest(sig('approval', thread));
    assert.equal(queue.listAfter(0, 10).length, 3);
    assert.deepEqual(engine.list({ limit: 2 }), {
      records: queue.listAfter(0, 2),
      revision: 3,
      hasMore: true,
    });
    engine.dispose();
  });

  it('对账：按游标分页拉；确认收到不等于办完；办完的不再出现在待处理里', async () => {
    const h = harness();
    const a = sig('approval', 'a');
    const b = sig('question', 'b');
    const c = sig('ready', 'c');
    for (const signal of [a, b, c]) h.engine.ingest(signal);
    await h.clock.advance(MINUTE);

    const first = h.engine.list({ limit: 2 });
    assert.equal(first.records.length, 2);
    assert.equal(first.hasMore, true);
    assert.equal(first.revision, 3);
    const second = h.engine.list({ after: first.records[1]?.revision ?? 0, limit: 2 });
    assert.equal(second.records.length, 1);
    assert.equal(second.hasMore, false);
    assert.equal(second.records[0]?.id, c.key);

    assert.equal(h.engine.acknowledge([a.key, a.key, '不存在']), 1, '同一条只确认一次');
    assert.equal(h.engine.pending().length, 3, '确认收到的事还没办，仍然欠着');
    if (a.itemId === null) throw new Error('审批应当带待办标识');
    assert.equal(h.engine.resolve({ threadId: 'a', itemIds: [a.itemId] }), 1);
    assert.deepEqual(h.engine.pending().map((record) => record.id), [b.key, c.key]);
    h.engine.dispose();
  });

  it('resolve 什么标识都不给时什么都不做，除非明确要求全部', () => {
    const h = harness();
    h.engine.ingest(sig('approval', 'a'));
    h.engine.ingest(sig('ready', 'a'));
    assert.equal(h.engine.resolve({ threadId: 'a' }), 0);
    assert.equal(h.engine.resolve({ threadId: 'a', requestIds: ['不对'] }), 0);
    assert.equal(h.engine.resolve({ threadId: '另一个线程', all: true }), 0);
    assert.equal(h.engine.resolve({ threadId: 'a', all: true }), 2);
    h.engine.dispose();
  });

  it('补发：从没发出去过的按类别各合成一条；发过的、太旧的、这一类关掉的不补', async () => {
    const clock = createFakeClock(NOON);
    const queue = createMemoryQueue();
    const sink = createRecordingSink();
    queue.put(stored({ id: 'approval:a:r1', kind: 'approval', threadId: 'a', at: NOON - 5 * MINUTE }));
    queue.put(stored({ id: 'approval:b:r2', kind: 'approval', threadId: 'b', at: NOON - 4 * MINUTE }));
    queue.put(stored({ id: 'ready:c:1', kind: 'ready', threadId: 'c', at: NOON - 3 * MINUTE }));
    // 上次已经发出去了。
    queue.put(stored({ id: 'approval:d:r4', kind: 'approval', threadId: 'd', deliveredAt: NOON - 30 * MINUTE }));
    // 太旧了。
    queue.put(stored({ id: 'question:e:r5', kind: 'question', threadId: 'e', at: NOON - 3 * HOUR }));
    // 已经办完了。
    queue.put(stored({ id: 'failed:f:6', kind: 'failed', threadId: 'f', state: 'resolved' }));
    // 这一类被关掉。
    queue.put(stored({ id: 'quota:g:7', kind: 'quota', threadId: 'g' }));
    const engine = createNotificationEngine({
      queue,
      sink,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      settings: { kinds: { quota: false } },
      catchUpMaxAgeMs: HOUR,
    });

    assert.equal(await engine.catchUp(), 3);
    assert.equal(sink.delivered.length, 2);
    assert.deepEqual(
      sink.delivered.map((content) => [content.kind, content.count, content.afterCursor]),
      [
        ['approval', 2, 0],
        ['ready', 1, 2],
      ],
    );
    // 发过的记下送达时间，再补一次不会重复。
    assert.equal(queue.get('approval:a:r1')?.deliveredAt, NOON);
    assert.equal(await engine.catchUp(), 0);
    assert.equal(sink.delivered.length, 2);
    engine.dispose();
  });

  it('首发失败：不影响队列，报给 onError；窗口结束时自动再发一次，这次成功，之后补发不重复', async () => {
    const h = harness();
    h.sink.failNext();
    h.engine.ingest(sig('approval'));
    await h.clock.flush();
    assert.equal(h.sink.delivered.length, 0);
    assert.equal(h.errors.length, 1);
    assert.ok(h.engine.lastError() instanceof Error);
    assert.equal(h.engine.pending().length, 1, '队列不受发送失败的影响');
    assert.equal(h.queue.get(h.engine.pending()[0]?.id ?? '')?.deliveredAt, null);
    // 窗口结束时把没送到的（就是首发失败的那一条）再发一次。
    await h.clock.advance(MINUTE);
    assert.equal(h.sink.delivered.length, 1);
    assert.equal(h.sink.delivered[0]?.count, 1);
    assert.equal(await h.engine.catchUp(), 0, '已经送到了，不重复');
    h.engine.dispose();
  });

  it('一直发不出去：窗口结束再试一次仍然失败，留给之后的补发', async () => {
    const h = harness();
    h.sink.failNext();
    h.sink.failNext();
    h.engine.ingest(sig('approval'));
    await h.clock.flush();
    await h.clock.advance(MINUTE);
    assert.equal(h.sink.delivered.length, 0);
    assert.equal(h.errors.length, 2);
    assert.equal(h.engine.openBatches().length, 0, '窗口已经关了，这条记录现在只等补发');
    assert.equal(await h.engine.catchUp(), 1);
    assert.equal(h.sink.delivered.length, 1);
    h.engine.dispose();
  });

  it('解决满一段时间的旧记录会被清掉，没解决的留着', async () => {
    const h = harness();
    const a = sig('approval', 'a');
    const b = sig('approval', 'b');
    h.engine.ingest(a);
    h.engine.ingest(b);
    h.engine.resolve({ threadId: 'a', all: true });
    await h.clock.advance(2 * HOUR);
    h.engine.prune(HOUR);
    assert.deepEqual(h.queue.listAfter(0, 10).map((record) => record.id), [b.key]);
    h.engine.dispose();
  });
});

describe('关闭与诊断', () => {
  it('dispose 之后不再发送，也不留定时器', async () => {
    const h = harness();
    h.engine.ingest(sig('ready'));
    h.engine.dispose();
    assert.equal(h.clock.pending(), 0);
    await h.clock.advance(HOUR);
    assert.equal(h.sink.delivered.length, 0);
    assert.equal(h.engine.pending().length, 1);
  });

  it('onDeliver 能看到内容与对应的记录', async () => {
    const h = harness();
    const seen: string[] = [];
    h.engine.onDeliver((_content, records) => {
      seen.push(...records.map((record) => record.id));
    });
    const signal = sig('approval');
    h.engine.ingest(signal);
    await h.clock.flush();
    assert.deepEqual(seen, [signal.key]);
    h.engine.dispose();
  });
});
