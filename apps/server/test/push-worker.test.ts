import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { notificationFixture } from './notification-fixture.ts';
import { waitFor } from './helpers.ts';

function worker(language = 'zh-CN') {
  type Banner = { title: string; body: string; tag: string; data: unknown };
  const shown: Banner[] = [];
  const opened: string[] = [];
  const focused: string[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const origin = 'https://test.invalid';
  const self = {
    location: { origin }, navigator: { language },
    addEventListener(name: string, listener: (event: unknown) => void) { listeners.set(name, listener); },
    registration: { async showNotification(title: string, options: Omit<Banner, 'title'>) { shown.push({ title, ...options }); } },
    clients: {
      async matchAll() { return opened.map(url => ({ url, async focus() { focused.push(url); } })); },
      async openWindow(url: string) { opened.push(url); },
    },
  };
  const source = readFileSync(new URL('../../web/offline-worker.js', import.meta.url), 'utf8');
  runInNewContext(source, { self, URL, __MARINA_SHELL__: { version: 'fixture' } });
  async function emit(name: string, event: object) {
    let work: Promise<void> | undefined;
    listeners.get(name)!({ ...event, waitUntil(task: Promise<void>) { work = task; } });
    await work;
  }
  return { shown, opened, focused, origin,
    push: (value: unknown) => emit('push', { data: { json: () => value } }),
    click: () => emit('notificationclick', { notification: { data: shown.at(-1)!.data, close() {} } }),
  };
}

it('FR-NTF-02/09 后台通知点击只导航到本站待办、审查页、线程或通知列表', async () => {
  const h = worker();
  const target = { threadId: 'th', itemId: 'q1&x' };
  const sample = { count: 1, generic: false, title: '标题', kind: 'question', target, url: 'https://elsewhere.invalid' };
  await h.push(sample);
  assert.equal(h.shown[0]!.tag, 'marina:question');
  assert.equal(h.shown[0]!.title, '标题');
  await h.click();
  await h.click();
  assert.deepEqual(h.opened, [h.origin + '/#/inbox?item=q1%26x']);
  assert.deepEqual(h.focused, h.opened);
  await h.push({ ...sample, kind: 'ready' });
  await h.click();
  assert.equal(h.opened.at(-1), h.origin + '/#/review/th');
  await h.push({ ...sample, kind: 'quota', target: { threadId: 't2', itemId: null } });
  await h.click();
  assert.equal(h.opened.at(-1), h.origin + '/#/threads/t2');
  await h.push({ ...sample, kind: 'ready', count: 5 });
  assert.equal(h.shown.at(-1)!.body, '5 个线程已就绪');
  assert.equal(h.shown.at(-1)!.title, 'Ruddan');
  await h.click();
  assert.equal(h.opened.at(-1), h.origin + '/#/notifications');
});

it('FR-NTF-09 单条提醒按环境、待办或审查定位，不完整的来源不能误投主环境', async () => {
  const h = worker();
  const target = { environmentId: 'env-B', itemId: 'request:7', threadId: 'thread-1' };
  const sample = { count: 1, generic: false, title: '项目', kind: 'approval', target };
  for (const [kind, path] of [['approval', '/inbox?item=request%3A7&env=env-B'],
    ['ready', '/review/thread-1?env=env-B'], ['quota', '/threads/thread-1?env=env-B']]) {
    await h.push({ ...sample, kind, target: { ...target, itemId: kind === 'quota' ? null : target.itemId } });
    await h.click();
    assert.equal(h.opened.at(-1), h.origin + '/#' + path);
  }
  for (const environmentId of ['', null, 'other&item=another', 'A/B', 'A'.repeat(129)]) {
    await h.push({ ...sample, target: { ...target, environmentId } });
    await h.click();
    assert.equal(h.opened.at(-1), h.origin + '/#/notifications');
  }
});

it('FR-NTF-08 隐私通知不携带标题、指令和目标，异常载荷不能生成外部跳转', async () => {
  const h = worker('en-US');
  await h.push({ generic: true, count: 1, title: 'secret', body: 'secret', target: { threadId: 'secret' }, kind: 'approval' });
  await h.click();
  assert.equal(h.shown[0]!.body, 'Approval needed');
  assert.doesNotMatch(JSON.stringify(h.shown), /secret/);
  assert.equal(h.opened.at(-1), h.origin + '/#/notifications');
  for (const value of [null, {}, { kind: 'constructor', count: 1 }, { kind: 'ready', count: 0 }]) await h.push(value);
  assert.equal(h.shown.length, 1);
});

it('FR-NTF-08/09/11 隐私与合并通知仅带队列游标，点击后由已配对的页面对账', async () => {
  const h = worker();
  for (const count of [1, 5]) {
    await h.push({ kind: 'ready', count, afterCursor: 0, generic: count === 1, title: 'private',
      target: { itemId: 'private-item', environmentId: 'private-env', threadId: 'private-thread' } });
    await h.click();
    assert.doesNotMatch(JSON.stringify(h.shown), /private/);
    assert.equal(h.opened.at(-1), h.origin + '/#/notifications?after=0&kind=ready&count=' + count);
  }
});

it('FR-NTF-08/09/11 模拟网关收取实际载荷，五条同类就绪一次送达并按持久队列回查', async t => {
  const f = await notificationFixture();
  const h = worker();
  try {
    await f.subscribe('notice-window');
    const env = f.app.getStatus().environmentId;
    const thread = await f.create('单条审批');
    const start = performance.now();
    await f.send(thread, 'ask-permission');
    await waitFor(() => f.service.requests.length === 1, '单条审批到达模拟网关');
    const approvalMs = Math.ceil(performance.now() - start);
    const approval = await f.content(0);
    const item = (await f.client.call('inbox.list', {})).items[0]!;
    assert.equal(approval.target.environmentId, env);
    await h.push(approval);
    await h.click();
    assert.equal(h.opened[0], h.origin + '/#/inbox?item=' + encodeURIComponent(item.id) + '&env=' + env);
    await f.prefs({ privacyMode: true });
    const since = Date.now();
    for (let i = 0; i < 5; i++) {
      const { thread: next } = await f.client.call('thread.create', { title: '不得发出-' + i, projectRoot: f.cwd,
        driverId: 'fake', command: [process.execPath] });
      await f.send(next.id, 'done');
    }
    const batch = f.notices.engine.openBatches().find(b => b.kind === 'ready');
    assert.equal(batch?.count, 5);
    assert.ok(batch && batch.closesAt >= since + 60000);
    assert.equal(f.service.requests.length, 1);
    const liveTimer = process.env.MARINA_NOTICE_REAL_WINDOW === '1';
    if (liveTimer) await waitFor(() => f.service.requests.length > 1, '正常的一分钟合并窗口', 75000);
    else await f.notices.engine.flush();
    const windowMs = Date.now() - since;
    if (liveTimer) assert.ok(windowMs >= 60000);
    const merged = await f.content(1);
    assert.equal(merged.generic, true);
    assert.equal(merged.count, 5);
    assert.equal(merged.target, null);
    const { records } = await f.client.call('notification.list', { after: merged.afterCursor, limit: 10 });
    assert.equal(records.length, 5);
    assert.ok(records.every(r => r.kind === 'ready' && r.itemId && r.state === 'pending'));
    const serialized = JSON.stringify(merged);
    for (const value of [env, '不得发出', f.cwd, ...records.flatMap(r => [r.threadId, r.id, r.itemId!])]) {
      assert.ok(!serialized.includes(value), '隐私载荷不得携带本机或记录的标识');
    }
    await h.push(merged);
    await h.click();
    assert.equal(h.opened.at(-1), h.origin + '/#/notifications?after=' + merged.afterCursor + '&kind=ready&count=5');
    await f.notices.sweep();
    await f.notices.engine.flush();
    assert.equal(f.service.requests.length, 2, '一条审批加一条合并提醒，复查不再发送');
    t.diagnostic(JSON.stringify({ liveTimer, approvalMs, windowMs, readyMessages: 1, queueSize: records.length }));
  } finally { await f.close(); }
});

it('FR-NTF-09 同一批中途已读的条目不会再次出现在推送的定位范围内', async () => {
  const f = await notificationFixture();
  const h = worker();
  try {
    await f.subscribe('sparse');
    await f.prefs({ privacyMode: true });
    for (let i = 0; i < 4; i++) await f.send(await f.create('保密-' + i), 'done');
    const { records } = await f.client.call('notification.list', {});
    assert.equal(records.length, 4);
    await f.client.call('notification.ack', { ids: [records[1]!.id] });
    await f.notices.engine.flush();
    assert.equal(f.service.requests.length, 1);
    const msg = await f.content(0);
    assert.equal(msg.count, 3);
    assert.equal(msg.offsets, '1.3.4');
    assert.equal(msg.afterCursor, records[0]!.revision - 1);
    assert.doesNotMatch(JSON.stringify(msg), /保密|threadId|environmentId|project|itemId/);
    await h.push(msg);
    await h.click();
    assert.equal(h.opened.at(-1), h.origin + '/#/notifications?after=' + msg.afterCursor + '&kind=ready&count=3&offsets=1.3.4');
    for (const offsets of ['private', '1.2&item=private', null]) {
      await h.push({ ...msg, offsets });
      await h.click();
      assert.equal(h.opened.at(-1), h.origin + '/#/notifications');
      assert.doesNotMatch(JSON.stringify(h.shown), /private/);
    }
  } finally { await f.close(); }
});
