import assert from 'node:assert/strict';
import { it } from 'node:test';
import { LOCAL_CONNECTION_SCOPES } from '@marina/contracts';
import { generateDeviceKeyPair } from '@marina/remote-auth';
import { MAILTO } from '../../../packages/notify-webpush/src/testing.ts';
import { dispatch } from '../src/rpc.ts';
import { waitFor } from './helpers.ts';
import { notificationFixture as fixture } from './notification-fixture.ts';

it('FR-NTF-01/03/11 审批立即送达，已读不处理，答复后标记完成，重启后可分页核对', async () => {
  const f = await fixture();
  try {
    const { id, created } = await f.subscribe('alpha');
    assert.equal(created, true);
    assert.deepEqual(await f.subscribe('alpha'), { id, created: false });
    const threadId = await f.create();
    await f.send(threadId, 'ask-permission');
    await waitFor(() => f.service.requests.length === 1, '立即推送');
    const { items } = await f.client.call('inbox.list', {});
    const notice = await f.content(0);
    assert.equal(notice.kind, 'approval');
    assert.equal(notice.title, '示例工程');
    assert.equal(notice.target.itemId, items[0]!.id);
    assert.equal(notice.target.threadId, threadId);
    assert.doesNotMatch(JSON.stringify(notice), /npm|ask-permission|cwd|requestId/);
    const { records } = await f.client.call('notification.list', {});
    assert.equal(records.length, 1);
    const ids = [records[0]!.id];
    assert.equal((await f.client.call('notification.ack', { ids })).changed, 1);
    assert.equal((await f.client.call('notification.ack', { ids })).changed, 0);
    assert.equal((await f.client.call('inbox.list', {})).items.length, 1);
    await f.client.call('inbox.resolve', { itemId: items[0]!.id, response: { optionId: 'allow' } });
    f.fake.sessions[0]!.finishTurn();
    await waitFor(() => f.notices.queue.revision() > 1, '就绪通知');
    await f.notices.engine.flush();
    assert.equal(f.service.requests.length, 2);
    await f.restart();
    assert.equal((await f.status(id)).registered, true);
    const first = await f.client.call('notification.list', { limit: 1 });
    assert.equal(first.records[0]!.state, 'resolved');
    assert.equal(first.hasMore, true);
    const rest = await f.client.call('notification.list', { after: first.records[0]!.revision });
    assert.deepEqual(rest.records.map(row => row.kind), ['ready']);
    assert.equal(f.service.requests.length, 2);
    const db = f.app.orchestrator.store.db.raw;
    const rows = ['push_host', 'push_subscriptions', 'notifications'].map(table => db.prepare('SELECT * FROM ' + table).all());
    const raw = JSON.stringify(rows);
    for (const value of [f.browser.keys.auth, f.browser.keys.p256dh, f.sub('alpha').endpoint,
      JSON.parse([...f.secrets.values()][0]!).privateKey, 'npm test']) assert.ok(!raw.includes(value));
  } finally { await f.close(); }
});

it('FR-NTF-06/08/09 隐私模式合并五个就绪事件，关闭类别时取消窗口并保留可核对记录', async () => {
  const f = await fixture();
  try {
    await f.subscribe('one');
    await f.prefs({ privacyMode: true });
    const threads: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = await f.create('私有标题 ' + i);
      threads.push(id);
      await f.send(id, 'done');
    }
    assert.equal(f.service.requests.length, 0);
    await f.notices.engine.flush();
    assert.equal(f.service.requests.length, 1);
    const msg = await f.content(0);
    assert.equal(msg.count, 5);
    assert.equal(msg.target, null);
    assert.equal(msg.generic, true);
    assert.doesNotMatch(JSON.stringify(msg), /私有标题|threadId|environmentId|project|itemId/);
    const id = threads[0]!;
    await f.send(id, 'fail');
    const kinds = f.app.settings.get().notifications.kinds;
    await f.prefs({ kinds: { ...kinds, failed: false } });
    await f.prefs({ kinds });
    await f.notices.engine.flush();
    await f.notices.sweep();
    assert.equal(f.service.requests.length, 1);
    assert.equal((await f.client.call('notification.list', { newestFirst: true, limit: 1 })).records[0]?.kind, 'failed');
    await f.send(id, 'limit');
    await f.notices.engine.flush();
    assert.ok((await f.client.call('notification.list', {})).records.some(row => row.kind === 'quota'));
  } finally { await f.close(); }
});

it('FR-NTF-10 失败设备重启后单独补发，成功设备不会重复收到，失效地址自动删除', async t => {
  const f = await fixture();
  const now = Date.now;
  let elapsed = 0;
  const clock = t.mock.method(Date, 'now', () => now() + elapsed);
  try {
    const one = await f.subscribe('one');
    const two = await f.subscribe('two');
    f.service.respond(req => ({ status: req.url.endsWith('two') ? 503 : 201 }));
    await f.send(await f.create(), 'done');
    await f.notices.engine.flush();
    assert.equal(f.service.requests.length, 2);
    assert.equal(f.notices.engine.pending()[0]!.deliveredAt, null);
    await f.restart();
    assert.equal(f.service.requests.length, 2);
    await f.notices.sweep();
    elapsed += 16000;
    f.service.respond(() => ({ status: 410 }));
    await f.notices.sweep();
    assert.equal(f.service.requests.length, 3);
    assert.ok(f.service.request(2).url.endsWith('two'));
    assert.equal((await f.status(one.id)).registered, true);
    assert.equal((await f.status(two.id)).registered, false);
    assert.ok(f.notices.engine.pending()[0]!.deliveredAt);
    await f.notices.sweep();
    assert.equal(f.service.requests.length, 3);
    const off = await f.client.call('push.configure', { subject: null });
    assert.equal(off.applicationServerKey, null);
    assert.equal(off.host?.count, 0);
    await waitFor(() => f.secrets.size === 0, '清除钥匙串中的记录');
  } finally { clock.mock.restore(); await f.close(); }
});

it('FR-NTF-08/11 只读设备不能登记，访客列表只返回授权线程，设备吊销同步删除订阅', async () => {
  const f = await fixture();
  try {
    const auth = f.app.auth;
    const local = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
    const device = (role: 'viewer' | 'controller') => {
      const { code } = auth.createPairingCode({ issuer: { kind: 'local' }, role });
      const facts = { loopback: true, tls: false };
      const { session } = auth.redeemPairingCode({ code, device: { name: 'device', publicKey: generateDeviceKeyPair().publicKey },
        facts, source: '127.0.0.1' });
      return { ...local, scopes: session!.scopes, sessionId: session!.id, transport: { facts, source: '127.0.0.1' } };
    };
    const remote = device('controller');
    const viewer = device('viewer');
    await assert.rejects(dispatch(f.app.ctx, viewer, 'push.subscribe', f.sub('viewer')), { code: 'permission_denied' });
    await assert.rejects(dispatch(f.app.ctx, remote, 'push.configure', { subject: null }), { code: 'permission_denied' });
    const sub = await dispatch(f.app.ctx, remote, 'push.subscribe', f.sub('remote')) as { id: string };
    assert.equal((await f.status(sub.id)).registered, false);
    await f.client.call('push.unsubscribe', sub);
    assert.equal((await f.status('test')).host?.count, 1);
    const first = await f.create();
    const guest = { ...local, restrictToThread: first };
    await f.send(first, 'ask-question');
    await f.send(await f.create('第二个项目'), 'ask-permission');
    await assert.rejects(dispatch(f.app.ctx, guest, 'push.subscribe', f.sub('guest')), { code: 'permission_denied' });
    await assert.rejects(dispatch(f.app.ctx, guest, 'notification.ack', { ids: [] }), { code: 'permission_denied' });
    const page = await dispatch(f.app.ctx, guest, 'notification.list', {}) as { records: { threadId: string; kind: string }[]; revision: number };
    assert.equal(page.revision, 1);
    assert.equal(page.records.length, 1);
    assert.equal(page.records[0]!.kind, 'question');
    assert.equal(page.records[0]!.threadId, first);
    assert.equal(f.service.requests.length, 0, '关闭网络访问时不推给远程设备');
    auth.revokeSession(remote.sessionId);
    assert.equal((await f.status('test')).host?.count, 0);
    await waitFor(() => !f.secrets.has(sub.id), '撤销时清除凭据');
  } finally { await f.close(); }
});

it('FR-NTF-02/08 仅接收合法订阅，停用时废弃待发内容，撤销期间不读取旧凭据继续发送', async () => {
  const f = await fixture();
  try {
    for (const endpoint of ['http://127.0.0.1/sub', 'https://example.com/sub', 'https://fcm.googleapis.com.example.org/push',
      'https://dev@web.push.apple.com/abc', 'https://fcm.googleapis.com:8080/push', 'https://fcm.googleapis.com/push#token']) {
      await assert.rejects(f.client.call('push.subscribe', { ...f.sub('bad'), endpoint }), { code: 'invalid_params' });
    }
    await assert.rejects(f.client.call('push.subscribe', { ...f.sub('bad'), expiresAt: 1 }), { code: 'invalid_params' });
    await assert.rejects(f.client.call('push.subscribe', { ...f.sub('bad'), keys: { p256dh: 'x', auth: 'y' } }), { code: 'invalid_params' });
    assert.equal(f.secrets.size, 1);
    const sub = await f.subscribe('slow');
    let release!: () => void;
    let waiting = false;
    const get = f.vault.get;
    f.vault.get = async id => {
      const value = await get(id);
      if (id === sub.id) await new Promise<void>(resolve => { waiting = true; release = resolve; });
      return value;
    };
    await f.send(await f.create(), 'ask-question');
    await waitFor(() => waiting, '模拟凭据库等待');
    await f.client.call('push.unsubscribe', sub);
    release();
    await f.notices.engine.flush();
    await f.subscribe('disabled');
    await f.prefs({ enabled: false });
    await f.send(await f.create(), 'ask-permission');
    await f.prefs({ enabled: true });
    await f.notices.sweep();
    await f.notices.engine.flush();
    assert.equal(f.service.requests.length, 0);
    assert.equal((await f.client.call('notification.list', {})).records.length, 2);
    assert.deepEqual((await f.client.call('notification.list', { alertsOnly: true })).records, []);
  } finally { await f.close(); }
});

it('FR-NTF-06/10 免打扰时不立即推送，重启仍保持安静，解除后只补发未读项', async () => {
  const f = await fixture();
  const time = (minutes: number) => {
    const now = new Date(Date.now() + minutes * 60000);
    return String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  };
  try {
    await f.subscribe('quiet');
    const quietHours = { enabled: true, start: time(-30), end: time(30) };
    await f.prefs({ quietHours });
    await f.send(await f.create(), 'ask-question');
    await f.send(await f.create(), 'ask-permission');
    await f.send(await f.create(), 'done');
    const unread = await f.create();
    await f.send(unread, 'done');
    await f.notices.engine.flush();
    await f.notices.sweep();
    assert.equal(f.service.requests.length, 0);
    const { records } = await f.client.call('notification.list', {});
    assert.deepEqual(records.map(row => row.kind), ['question', 'approval', 'ready', 'ready']);
    await f.client.call('notification.ack', { ids: [records[2]!.id] });
    await f.restart();
    await f.notices.sweep();
    assert.equal(f.service.requests.length, 0);
    // 会话恢复会撤销当时尚未答复的请求。已结束的线程仍有就绪记录。
    assert.deepEqual((await f.client.call('notification.list', {})).records.map(row => row.state),
      ['resolved', 'resolved', 'acknowledged', 'pending']);
    await f.prefs({ quietHours: { ...quietHours, enabled: false } });
    await f.notices.sweep();
    await f.notices.sweep();
    assert.equal(f.service.requests.length, 1);
    const message = await f.content(0);
    assert.equal(message.kind, 'ready');
    assert.equal(message.count, 1);
    assert.equal(message.target.threadId, unread);
    assert.equal((await f.client.call('inbox.list', {})).items.length, 0);
    assert.deepEqual(f.notices.engine.pending().map(row => row.kind), ['ready', 'ready']);
  } finally { await f.close(); }
});

it('FR-NTF-02/08 凭据库不可用时安全失败，迟到的保存不能重新开启主机推送', async () => {
  const f = await fixture();
  let release: (() => void) | undefined;
  try {
    const save = f.vault.save;
    f.vault.save = async () => { throw new Error('private details'); };
    await assert.rejects(f.subscribe('locked'), { code: 'unavailable', message: /无法保存推送凭据/ });
    assert.equal((await f.status('any')).host?.count, 0);
    f.vault.save = save;
    await f.subscribe('retry');
    await f.client.call('push.configure', { subject: null });
    await waitFor(() => f.secrets.size === 0, '等待旧凭据移除');
    f.vault.save = async (id, raw) => {
      await new Promise<void>(resolve => { release = resolve; });
      await save(id, raw);
    };
    const local = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
    const saving = assert.rejects(f.notices.push.configure(local, MAILTO), { code: 'conflict' });
    await waitFor(() => !!release, '等待新凭据保存');
    await f.client.call('push.configure', { subject: null });
    release!();
    await saving;
    assert.equal((await f.status('any')).applicationServerKey, null);
    await waitFor(() => f.secrets.size === 0, '停用后的迟到凭据必须移除');
  } finally { release?.(); await f.close(); }
});

it('FR-NTF-06 项目回合仅创建一张审查卡，复验及过期沿用原卡、已读状态和通知', async () => {
  const f = await fixture();
  try {
    await f.subscribe('review');
    const { thread } = await f.client.call('thread.create', { title: '审查', projectRoot: f.cwd,
      driverId: 'fake', command: [process.execPath] });
    await f.send(thread.id, 'done');
    const { records } = await f.client.call('notification.list', {});
    const { items } = await f.client.call('inbox.list', {});
    assert.equal(items.length, 1);
    assert.equal(items[0]!.kind, 'review');
    assert.equal(records.length, 1);
    assert.equal(records[0]!.itemId, items[0]!.id);
    for (const reason of ['passed', 'expired', 'failed', 'passed']) {
      f.app.orchestrator.commit(thread.id, [], { state: reason === 'passed' ? 'ready' : 'readyUnverified', reason: 'verify:' + reason });
      assert.deepEqual((await f.client.call('inbox.list', {})).items.map(i => i.id), [items[0]!.id]);
    }
    await f.notices.engine.flush();
    assert.equal(f.service.requests.length, 1);
    assert.equal((await f.content(0)).target.itemId, items[0]!.id);
    await f.client.call('notification.ack', { ids: [records[0]!.id] });
    f.app.orchestrator.commit(thread.id, [], { state: 'readyUnverified', reason: 'verify:expired' });
    await f.notices.sweep();
    await f.notices.engine.flush();
    assert.deepEqual((await f.client.call('notification.list', {})).records.map(row => row.state), ['acknowledged']);
    assert.equal(f.service.requests.length, 1);
  } finally { await f.close(); }
});

it('FR-NTF-10 主机在等待凭据时重启，未发出的就绪提醒重启后只补发一次', async () => {
  const f = await fixture();
  let release: (() => void) | undefined;
  try {
    const sub = await f.subscribe('restart');
    const get = f.vault.get;
    f.vault.get = async id => {
      if (id === sub.id) await new Promise<void>(resolve => { release = resolve; });
      return get(id);
    };
    await f.send(await f.create(), 'done');
    const flush = f.notices.engine.flush();
    await waitFor(() => !!release, '等待读取凭据');
    const old = f.notices;
    const restart = f.restart();
    f.vault.get = get;
    release!();
    try {
      await flush;
      assert.equal(f.service.requests.length, 0);
      assert.equal(old.engine.pending()[0]?.deliveredAt, null);
    } finally {
      // 断言失败也等新主机就绪，交给外层清理，避免重复关旧库并留下一个监听中的服务。
      await restart;
    }
    await f.notices.sweep();
    await f.notices.sweep();
    assert.equal(f.service.requests.length, 1);
    assert.equal((await f.content(0)).kind, 'ready');
  } finally { release?.(); await f.close(); }
});

it('FR-NTF-10 审批首次发送失败，退避结束可立即对账，窗口到期时不重复', async t => {
  const f = await fixture();
  const now = Date.now;
  let elapsed = 0;
  const clock = t.mock.method(Date, 'now', () => now() + elapsed);
  try {
    await f.subscribe('recover');
    f.service.respond(() => ({ status: 503 }));
    await f.send(await f.create(), 'ask-permission');
    await waitFor(() => !!f.notices.engine.lastError(), '等待首次失败');
    assert.equal(f.service.requests.length, 1);
    f.service.respond(() => ({ status: 201 }));
    elapsed = 10000;
    await f.notices.sweep();
    assert.equal(f.service.requests.length, 1);
    elapsed = 20000;
    await f.notices.sweep();
    assert.equal(f.service.requests.length, 2);
    assert.equal((await f.content(1)).kind, 'approval');
    await f.notices.engine.flush();
    assert.equal(f.service.requests.length, 2);
  } finally { clock.mock.restore(); await f.close(); }
});
