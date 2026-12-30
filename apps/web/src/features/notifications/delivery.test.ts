import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Notice, Transport, TransportEvent, RpcParams } from '../../lib/transport.ts';
import { desktopBridge, desktopPermission, showDesktop } from './desktop.ts';
import { createLocalNotifier, routeNotice, type LocalNotice } from './engine.ts';
import { readNoticeFeed, watchNotifications } from './feed.ts';
import { noticeBatch, noticeTarget, queueHint } from './policy.ts';

const notice = (revision: number, kind: Notice['kind'] = 'ready'): Notice => ({
  id: 'n-' + revision, revision, kind, threadId: 't-' + revision, itemId: 'item-' + revision,
  threadTitle: 'private ' + revision, at: Date.now(), state: 'pending',
});
const policy = {
  enabled: true, privacyMode: false, kinds: { approval: true, question: true, ready: true, failed: true, quota: true },
  quietHours: { enabled: false, start: '22:00', end: '07:00' },
};
const texts = { generic: () => '通用提醒', titled: (_: string, title: string) => title,
  merged: (count: number) => String(count), body: () => '点开查看' };

it('FR-NTF-11 跨页对账只补齐基线之后的提醒，同一次拉取中途新增的留给下一轮', async () => {
  const calls: RpcParams<'notification.list'>[] = [];
  let head = 30;
  const transport = { call: async (method: string, input: RpcParams<'notification.list'>) => {
    assert.equal(method, 'notification.list');
    calls.push(input);
    const max = Math.min(head, (input.before ?? Infinity) - 1);
    const start = input.after ?? 0;
    const records = Array.from({ length: Math.min(input.limit!, max - start) }, (_, i) => notice(start + i + 1));
    const result = { records, revision: head, hasMore: max > start + records.length };
    if (start === 30) head = 275;
    return result;
  } } as unknown as Transport;
  const baseline = await readNoticeFeed(transport);
  assert.deepEqual(baseline, { revision: 30, records: [] });
  head = 260;
  const updates = await readNoticeFeed(transport, baseline.revision);
  assert.equal(updates.revision, 260);
  assert.deepEqual(updates.records.map(r => r.revision), Array.from({ length: 230 }, (_, i) => i + 31));
  assert.equal(calls[2]?.before, 261);
  assert.equal((await readNoticeFeed(transport, updates.revision)).records.length, 15);
  assert.ok(calls.slice(1).every(input => input.alertsOnly));
});

it('FR-NTF-06/09 同步期间收到变化串行补读，恢复后同批五条合并为一条，重复事件不重发', async () => {
  const shown: LocalNotice[] = [];
  const afters: (number | undefined)[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const notifier = createLocalNotifier({
    items: async after => {
      afters.push(after);
      if (after === undefined) {
        await gate;
        return { revision: 1, records: [] };
      }
      return { revision: 6, records: after === 1 ? [2, 3, 4, 5, 6].map(n => notice(n)) : [] };
    },
    policy: async () => policy, canShow: () => true, texts, show: n => shown.push(n),
  });
  const first = notifier.start();
  const sync = notifier.sync();
  void notifier.sync();
  release();
  await Promise.all([first, sync]);
  await notifier.sync();
  assert.deepEqual(afters, [undefined, 1, 6]);
  assert.deepEqual(shown.map(n => [n.count, n.silent, n.path]), [[5, false, '/notifications']]);
});

it('FR-NTF-08/11 读取隐私设置出错保留原游标，重试后传给桌面壳的消息不含敏感信息', async () => {
  const sent: object[] = [];
  const port = { async postMessage(message: Record<string, unknown>) { sent.push(message); return true; } };
  const afters: (number | undefined)[] = [];
  let reads = 0;
  const notifier = createLocalNotifier({
    items: async after => {
      afters.push(after);
      return after === undefined ? { records: [], revision: 1 } : { revision: 2, records: [notice(2, 'approval')] };
    },
    policy: async () => {
      if (++reads === 1) throw new Error('offline');
      return { ...policy, privacyMode: true };
    },
    canShow: () => true, texts, show: n => { void showDesktop(port, n); },
  });
  await notifier.start();
  await notifier.sync();
  assert.deepEqual(sent, []);
  await notifier.sync();
  assert.deepEqual(afters, [undefined, 1, 1]);
  assert.deepEqual(sent, [{ type: 'notify', title: '通用提醒', body: '点开查看', tag: 'marina:approval', silent: false, path: '/notifications' }]);
});

it('FR-NTF-02 桌面桥只识别支持显式授权的版本，查询不会触发授权请求', async () => {
  const calls: unknown[] = [];
  const port = { async postMessage(input: Record<string, unknown>) {
    calls.push(input.type);
    return input.type === 'notification.request' ? 'granted' : 'default';
  } };
  const app = { __marinaDesktop: true, webkit: { messageHandlers: { marina: port } } };
  assert.equal(desktopBridge(app), null);
  assert.equal(desktopBridge({ ...app, __marinaNotifications: 1 }), port);
  assert.equal(await desktopPermission(port), 'default');
  assert.deepEqual(calls, ['notification.status']);
  assert.equal(await desktopPermission(port, true), 'granted');
  assert.deepEqual(calls, ['notification.status', 'notification.request']);
  await assert.rejects(desktopPermission({ async postMessage() { return 'unexpected'; } }), /通知权限/);
});

it('FR-NTF-02 Tauri 的 macOS 通知通道单独接收提醒，不接管导出或旧版 WebKit 的其他操作', async () => {
  const calls: Record<string, unknown>[] = [];
  const alerts = { async postMessage(input: Record<string, unknown>) {
    calls.push(input);
    return input.type === 'notify' ? true : 'granted';
  } };
  const exportOnly = { async postMessage() { throw new Error('wrong handler'); } };
  const webkit = { messageHandlers: { marina: exportOnly, ruddanNotificationsV1: alerts } };
  const port = desktopBridge({ webkit });
  assert.ok(port);
  assert.equal(port, alerts);
  assert.equal(await desktopPermission(port), 'granted');
  await showDesktop(port, { count: 1, title: '需要回答', body: '点开查看', tag: 'marina:question', path: '/inbox', silent: true });
  assert.deepEqual(calls, [
    { type: 'notification.status' },
    { type: 'notify', title: '需要回答', body: '点开查看', tag: 'marina:question', path: '/inbox', silent: true },
  ]);
  assert.equal(desktopBridge({ webkit: { messageHandlers: {} } }), null);
  assert.equal(desktopBridge({ __marinaDesktop: true, webkit: { messageHandlers: { marina: exportOnly } } }), null);
});

it('FR-NTF-08/09 同一来源的私密分组记录相对位置，跨分钟清空，正文和来源标识不交给系统', async () => {
  const shown: LocalNotice[] = [];
  const key = 'f'.repeat(32);
  let now = 123456;
  let revision = 6;
  const notifier = createLocalNotifier({
    items: async after => ({ revision, records: after === undefined ? [] : [notice(revision)] }),
    policy: async () => ({ ...policy, privacyMode: true }), texts, now: () => now, canShow: () => true,
    show: value => shown.push(routeNotice(value, 'env-private', key)),
  });
  await notifier.start();
  for (const next of [7, 8, 11, 12]) {
    revision = next;
    await notifier.sync();
  }
  const base = '/notifications?after=6&kind=ready&count=';
  assert.equal(shown[0]?.path, base + '1&source=' + key);
  assert.equal(shown[1]?.path, base + '2&source=' + key);
  assert.equal(shown[2]?.path, base + '3&offsets=1.2.5&source=' + key);
  assert.equal(shown[3]?.path, base + '4&offsets=1.2.5.6&source=' + key);
  assert.ok(shown.every(n => n.tag === 'marina:ready:' + key));
  assert.deepEqual(shown.map(n => n.silent), [false, true, true, true]);
  assert.doesNotMatch(JSON.stringify(shown), /private|item-|t-7/);
  now += 60000;
  revision++;
  await notifier.sync();
  assert.equal(shown.at(-1)?.path, '/notifications?after=12&kind=ready&count=1&source=' + key);
  assert.equal(shown.at(-1)?.silent, false);
});

it('FR-NTF-09 分组逐页回查不会包含穿插或后来新增的记录，同类但未发送的条目也不算入', () => {
  const range = queueHint(new URLSearchParams('after=6&kind=ready&count=4&offsets=1.2.55.57'))!;
  const first = noticeBatch(range);
  assert.deepEqual(first.params, { after: 6, before: 64, limit: 30 });
  const all = Array.from({ length: 80 }, (_, i) => notice(i + 1));
  assert.deepEqual(all.filter(first.includes).map(r => r.revision), [7, 8, 61, 63]);
  assert.ok(!first.includes(notice(7, 'failed')));
  const next = noticeBatch(range, first.next(36));
  assert.deepEqual(next.params, { after: 60, before: 64, limit: 3 });
  assert.deepEqual(all.filter(next.includes).map(r => r.revision), [61, 63]);
  assert.equal(next.next(63), undefined);
  const contiguous = noticeBatch({ after: 6, count: 31, kind: 'ready' });
  assert.equal(contiguous.next(36), 36);
  assert.equal(contiguous.next(37), undefined);
  assert.equal(noticeTarget({ ...notice(1), threadId: 'th?a' }, 'env-B'), '/review/th%3Fa?env=env-B');
  assert.equal(noticeTarget({ ...notice(1, 'approval'), itemId: 'abc&d' }, 'env-B'), '/inbox?item=abc%26d&env=env-B');
  assert.equal(noticeTarget({ ...notice(1), state: 'resolved' }, 'env-B'), '/threads/t-1?env=env-B');
});

it('FR-NTF-11 拒绝无效、重复、非递增和超范围的分组游标', () => {
  assert.deepEqual(queueHint(new URLSearchParams('after=0&kind=question&count=1')), { after: 0, kind: 'question', count: 1 });
  for (const query of ['after=-1&kind=ready&count=5', 'after=0&kind=ready&count=0',
    'after=9007199254740990&kind=ready&count=1', 'after=2&kind=nope&count=2',
    'after=1&kind=failed&count=4&offsets=1.2.3', 'after=0&kind=ready&count=2&offsets=2.3',
    'after=0&kind=ready&count=2&offsets=1.1', 'after=0&kind=ready&count=2&offsets=1.9007199254740991',
    'after=1&kind=question&count=3&offsets=1.3.2', 'after=1&kind=question&count=3&offsets=1.3.secret']) {
    assert.equal(queueHint(new URLSearchParams(query)), null);
  }
});

it('FR-NTF-08/11 网络在线但读取失败，静默重试原游标，新的事件可提前重试，移除环境立即停止', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const calls: (number | undefined)[] = [];
  const shown: LocalNotice[] = [];
  let emit!: (event: TransportEvent) => void;
  let revision = 1;
  let fail = true;
  const stop = watchNotifications({
    connectionState: 'online',
    subscribe: fn => { emit = fn; return () => { emit = () => {}; }; },
  }, {
    texts, canShow: () => true, show: n => shown.push(n),
    items: async after => {
      calls.push(after);
      if (calls.length === 2) throw new Error('队列暂时不可用');
      return { revision, records: after !== undefined && after < revision ? [notice(revision)] : [] };
    },
    policy: async () => {
      if (fail) throw new Error('设置暂时不可用');
      return { ...policy, privacyMode: true };
    },
  });
  const change = () => emit({ type: 'inbox.changed', revision, added: [], removed: [], changed: [], at: 0 });
  await advance(0);
  revision++;
  change();
  await advance(500);
  await advance(5000);
  assert.deepEqual(calls, [undefined, 1, 1]);
  assert.equal(shown.length, 0);
  fail = false;
  await advance(4999);
  assert.equal(shown.length, 0);
  await advance(1);
  assert.deepEqual(shown.map(n => n.title), ['通用提醒']);
  fail = true;
  revision++;
  change();
  await advance(500);
  fail = false;
  change();
  await advance(250);
  change();
  await advance(250);
  assert.deepEqual(shown.map(n => n.count), [1, 2]);
  await advance(5000);
  fail = true;
  revision++;
  change();
  await advance(500);
  stop();
  fail = false;
  change();
  await advance(5000);
  assert.deepEqual(calls, [undefined, 1, 1, 1, 2, 2, 3]);
  assert.equal(shown.length, 2);
});
