import { createServer, connect, type Socket } from 'node:net';
import { raceRoutes, routeAddress, readRoutes } from './browser-routes.ts';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createApp } from '../../../server/src/app.ts';
import { scratch } from '../../../server/src/workspace/test-helpers.ts';
import { FakeAdapter } from '../../../server/test/fake-adapter.ts';
import { waitFor } from '../../../server/test/helpers.ts';
import { browserConnection, pairBrowser, type Access } from './browser-pair.ts';
import { createCredentialStore, type CredentialBacking } from './device-credential.ts';
import { createLiveTransport } from './live-transport.ts';
import { MAX_CLOCK_SKEW_MS } from './device-auth.ts';
import { inspectHost } from '../features/inbox/linked-hosts.ts';

async function setup() {
  const tmp = scratch('web-device');
  const app = createApp({ dataDir: tmp.dir, adapters: new Map([['fake', new FakeAdapter()]]),
    knownBinaries: [], remoteBind: '127.0.0.1', remotePort: 0, idleReclaim: false });
  const local = await app.listen(0);
  const remote = await app.remote.listen();
  const localUrl = local.url.replace('http:', 'ws:') + '/rpc';
  const url = 'ws://127.0.0.1:' + remote.port + '/rpc';
  const admin = createLiveTransport({ url: localUrl });
  const host = await admin.call('env.describe', {});
  let record: unknown;
  const backing: CredentialBacking = {
    read: async () => structuredClone(record),
    write: async value => { record = structuredClone(value); },
    erase: async () => { record = undefined; },
  };
  const devices: ReturnType<typeof browserConnection>[] = [];
  async function open(address = url) {
    const events: Access[] = [];
    const live = browserConnection(address, createCredentialStore(backing), event => events.push(event));
    devices.push(live);
    live.connect();
    await waitFor(() => events.length > 0, '浏览器判断主机类型', 12000);
    return { live, events };
  }
  return { admin, app, url, localUrl, host, open, backing, cwd: tmp.dir, async close() {
    for (const device of devices) device.dispose();
    admin.dispose(); await app.close(); tmp.cleanup();
  } };
}

it('FR-INB-01 附加环境只核对远程网关，结束后释放连接且不注册设备', async () => {
  const f = await setup();
  try {
    const controller = new AbortController();
    await assert.rejects(inspectHost(f.localUrl, controller.signal));
    assert.deepEqual(await inspectHost(f.url, controller.signal),
      { environmentId: f.host.environmentId, name: f.host.name });
    controller.abort();
    await assert.rejects(inspectHost(f.url, controller.signal));
    await waitFor(() => f.app.remote.pendingHandshakes === 0, '核对后释放连接');
    assert.equal(f.app.remote.authenticated, 0);
    assert.deepEqual((await f.admin.call('session.list', {})).devices, []);
  } finally { await f.close(); }
});

it('FR-RMT-04、07、09 浏览器配对、刷新重连、按权限访问与实时撤销', async () => {
  const f = await setup();
  try {
    const local = await f.open(f.localUrl);
    assert.deepEqual(local.events[0], { state: 'ready', remote: false });
    const anonymous = await f.open();
    assert.equal(anonymous.events[0]?.state, 'pair');
    await waitFor(() => f.app.remote.pendingHandshakes === 0, '等待输入期间释放未授权连接');
    const grant = await f.admin.call('env.pair.create', { role: 'viewer' });
    const store = createCredentialStore(f.backing);
    const result = await pairBrowser(f.url, f.host, store, grant.code, '浏览器');
    assert.equal(result, null);
    const device = await store.load();
    assert.ok(device);
    assert.equal((device.key as CryptoKey).extractable, false);
    await assert.rejects(pairBrowser(f.url, f.host, store, grant.code, '重复兑换'), { code: 'code_used' });
    const first = await f.open();
    assert.deepEqual(first.events[0], { state: 'ready', remote: true });
    assert.equal(first.live.session?.id, device.sessionId);
    assert.equal(first.live.supports('thread.send'), false);
    await assert.rejects(first.live.call('thread.send', { threadId: 'other', text: 'no', clientMessageId: 'blocked' }), { code: 'permission_denied' });
    first.live.dispose();
    const second = await f.open();
    assert.equal(second.live.session?.id, device.sessionId);
    assert.deepEqual((await second.live.call('thread.list', {})).threads, []);
    await f.admin.call('session.revokeDevice', { deviceId: device.device.id });
    await waitFor(() => second.events.some(e => e.state === 'pair' && e.reason === 'unauthorized'), '收到实时撤销');
    await assert.rejects(second.live.call('thread.list', {}));
    const after = await f.open();
    assert.equal(after.events[0]?.state, 'pair');
  } finally { await f.close(); }
});

it('FR-RMT-12 浏览器等待审批，先核对主机、审批后一次性认领，换环境拒绝连接', async () => {
  const f = await setup();
  const other = await setup();
  try {
    const grant = await f.admin.call('env.pair.create', { role: 'responder', requireApproval: true });
    const store = createCredentialStore(f.backing);
    await assert.rejects(pairBrowser(f.url, other.host, store, grant.code, '错误环境'), { code: 'wrong_environment' });
    const pending = await pairBrowser(f.url, f.host, store, grant.code, '待批准浏览器');
    assert.ok(pending);
    assert.equal(await pending.check(), false);
    assert.equal(await store.load(), null);
    await f.admin.call('session.approveDevice', { deviceId: pending.deviceId });
    assert.equal(await pending.check(), true);
    assert.equal((await store.load())?.device.id, pending.deviceId);
    await assert.rejects(pending.check());
    const connected = await f.open();
    assert.equal(connected.live.session?.deviceId, pending.deviceId);
    const moved = await f.open(other.url);
    assert.ok(moved.events.some(e => e.state === 'pair' && e.reason === 'wrong_environment'));
  } finally { await other.close(); await f.close(); }
});

it('FR-OPS-09 初次访问与提交时分别核对两端时钟，校准后同一枚配对码仍可使用', async () => {
  const f = await setup();
  try {
    const store = createCredentialStore(f.backing);
    const grant = await f.admin.call('env.pair.create', { role: 'viewer' });
    const status = f.app.ctx.getStatus;
    let offset = MAX_CLOCK_SKEW_MS + 60_000;
    f.app.ctx.getStatus = () => ({ ...status(), now: Date.now() + offset });
    const first = await f.open();
    assert.ok(first.events.every(event => event.state === 'pair' && event.reason === 'clock_skew'));
    assert.equal(first.live.session, null);
    offset = 0;
    const corrected = await f.open();
    assert.ok(corrected.events.every(event => event.state === 'pair' && event.reason === 'unpaired'));
    offset = -MAX_CLOCK_SKEW_MS - 60_000;
    await assert.rejects(pairBrowser(f.url, f.host, store, grant.code, '时间测试'), { code: 'clock_skew' });
    assert.equal((await f.admin.call('session.list', {})).devices.length, 0);
    assert.equal(await store.load(), null);
    offset = 0;
    assert.equal(await pairBrowser(f.url, f.host, store, grant.code, '时间测试'), null);
    const paired = await store.load();
    assert.ok(paired);
    offset = MAX_CLOCK_SKEW_MS + 60_000;
    const skewed = await f.open();
    assert.ok(skewed.events.every(event => event.state === 'pair' && event.reason === 'clock_skew'));
    offset = 0;
    assert.equal((await f.open()).live.session?.id, paired.sessionId);
  } finally { await f.close(); }
});

it('FR-OPS-09 审批后认领前若时钟失准，不消耗一次性认领凭据', async () => {
  const f = await setup();
  try {
    const store = createCredentialStore(f.backing);
    const grant = await f.admin.call('env.pair.create', { role: 'viewer', requireApproval: true });
    const pending = await pairBrowser(f.url, f.host, store, grant.code, '批准测试');
    assert.ok(pending);
    await f.admin.call('session.approveDevice', { deviceId: pending.deviceId });
    const status = f.app.ctx.getStatus;
    f.app.ctx.getStatus = () => ({ ...status(), now: Date.now() - MAX_CLOCK_SKEW_MS - 60_000 });
    await assert.rejects(pending.check(), { code: 'clock_skew' });
    assert.equal(await store.load(), null);
    f.app.ctx.getStatus = status;
    assert.equal(await pending.check(), true);
    assert.equal((await store.load())?.device.id, pending.deviceId);
  } finally { await f.close(); }
});

it('FR-OPS-09 浏览器保存的设备标识与主机确认的会话不一致时，工作区不会进入就绪状态', async () => {
  const f = await setup();
  try {
    const store = createCredentialStore(f.backing);
    const grant = await f.admin.call('env.pair.create', { role: 'viewer' });
    await pairBrowser(f.url, f.host, store, grant.code, '合成记录');
    const credential = await store.load();
    assert.ok(credential);
    await store.save({ ...credential, device: { ...credential.device, id: 'other-device' } });
    const first = await f.open();
    assert.ok(first.events.every(event => event.state === 'pair' && event.reason === 'invalid_grant'));
    assert.equal(first.live.session, null);
  } finally { await f.close(); }
});

it('FR-OPS-09 无法对应设备的兑换回执不会写入浏览器，待批准回执也不能携带已生效会话', async () => {
  const f = await setup();
  try {
    const store = createCredentialStore(f.backing);
    const redeem = f.app.ctx.auth.redeemPairingCode;
    f.app.ctx.auth.redeemPairingCode = input => {
      const result = redeem(input);
      return { ...result, device: { ...result.device, id: 'another-id' } };
    };
    const first = await f.admin.call('env.pair.create', { role: 'viewer' });
    await assert.rejects(pairBrowser(f.url, f.host, store, first.code, '测试一'), { code: 'invalid_grant' });
    assert.equal(await store.load(), null);
    f.app.ctx.auth.redeemPairingCode = input => ({ ...redeem(input), pendingToken: 'inconsistent-response' });
    const second = await f.admin.call('env.pair.create', { role: 'viewer' });
    await assert.rejects(pairBrowser(f.url, f.host, store, second.code, '测试二'), { code: 'invalid_grant' });
    assert.equal(await store.load(), null);
  } finally { await f.close(); }
});

it('FR-RMT-08 路由去重、限制明文连接、过滤异常存储', () => {
  const primary = 'wss://main.example/rpc';
  for (const bad of ['http://example.org', 'ws://127.0.0.1:1234', 'https://user@host', 'https://host/path',
    'https://host?code=1', 'wss://host/#key', 'data:,test']) assert.equal(routeAddress(bad, primary), null);
  assert.deepEqual(readRoutes([null, {}, { url: primary, priority: 0 }, { url: 'https://host', priority: 9 },
    { url: 'https://HOST:443', priority: 1 }, { url: 'wss://host/rpc', priority: 2 }], primary),
    [{ url: 'wss://host/rpc', priority: 1 }]);
});

it('FR-RMT-08、18 复用一次配对，优先路径断开后切换到同一环境，跳过错误环境和本机管理端口', async () => {
  const f = await setup();
  const wrong = await setup();
  const peers = new Set<Socket>();
  const relay = createServer(client => {
    const remote = connect(Number(new URL(f.url).port), '127.0.0.1');
    peers.add(client);
    client.pipe(remote).pipe(client);
    client.on('error', () => client.destroy());
    remote.on('error', () => remote.destroy());
    client.on('close', () => { peers.delete(client); remote.destroy(); });
    remote.on('close', () => client.destroy());
  });
  try {
    await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve));
    const address = relay.address();
    assert.ok(address && typeof address !== 'string');
    const preferred = 'ws://127.0.0.1:' + address.port + '/rpc';
    const grant = await f.admin.call('env.pair.create', { role: 'viewer' });
    await pairBrowser(f.url, f.host, createCredentialStore(f.backing), grant.code, '多地址');
    const first = await f.open();
    const id = first.live.session?.id;
    assert.ok(id);
    assert.ok(await first.live.deviceRoutes?.save([wrong.url, f.localUrl, preferred].map(url => ({ url, priority: 0 }))));
    first.live.dispose();
    const { live, events } = await f.open();
    assert.equal(live.deviceRoutes?.current(), preferred);
    assert.equal(live.session?.id, id);
    const { thread } = await f.admin.call('thread.create', {
      commandId: 'route-test', driverId: 'fake', command: [process.execPath], cwd: f.cwd, mode: 'supervised',
    });
    const threadId = thread.id;
    const received: number[] = [];
    const phases: string[] = [];
    const off = live.subscribe(event => {
      if (event.type === 'thread.event' && event.threadId === threadId) received.push(event.seq);
      if (event.type === 'thread.sync' && event.threadId === threadId) phases.push(event.state);
    });
    const unwatch = live.watchThread!(threadId, 0);
    await waitFor(() => received.length > 0, '优先路径收到线程事件');
    relay.close();
    for (const peer of peers) peer.destroy();
    await waitFor(() => live.connectionState !== 'online', '优先路径已断开');
    await f.admin.call('thread.send', { threadId, clientMessageId: 'during-outage', text: 'ask-question' });
    const history = await f.admin.call('thread.history', { threadId });
    assert.ok(history.events.length > received.length);
    await waitFor(() => events.length > 1 && live.connectionState === 'online' && live.deviceRoutes?.current() === f.url, '切换至直连', 12000);
    assert.equal(live.session?.id, id);
    assert.equal(live.supports('thread.send'), false);
    await waitFor(() => received.length >= history.events.length, '直连补齐断线期间事件');
    const after = await live.call('thread.history', { threadId });
    await waitFor(() => received.length >= after.events.length, '追平主机记录');
    assert.deepEqual(received, after.events.map(event => event.seq));
    assert.deepEqual(phases.slice(-3), ['offline', 'syncing', 'live']);
    unwatch();
    off();
    assert.ok(events.every(e => e.state === 'ready' && e.remote));
    await waitFor(() => wrong.app.remote.pendingHandshakes === 0, '错误环境的探测连接已关闭');
    await live.deviceRoutes?.save([]);
    assert.deepEqual(await (await f.open()).live.deviceRoutes?.list(), []);
  } finally {
    if (relay.listening) relay.close();
    for (const peer of peers) peer.destroy();
    await wrong.close();
    await f.close();
  }
});

it('FR-RMT-08 同优先级的慢路径不阻塞可用路径，获胜和取消后清理探测', async () => {
  const f = await setup();
  const peers = new Set<Socket>();
  const stalled = createServer(client => {
    peers.add(client);
    client.resume();
    client.on('error', () => client.destroy());
    client.on('close', () => peers.delete(client));
  });
  try {
    await new Promise<void>(resolve => stalled.listen(0, '127.0.0.1', resolve));
    const address = stalled.address();
    assert.ok(address && typeof address !== 'string');
    const slow = 'ws://127.0.0.1:' + address.port + '/rpc';
    const controller = new AbortController();
    const winner = await raceRoutes(slow, [{ url: f.url, priority: 1 }], f.host.environmentId, controller.signal);
    assert.equal(winner.url, f.url);
    winner.wire.close();
    await waitFor(() => peers.size === 0, '关闭慢路径');
    const pending = raceRoutes(slow, [], f.host.environmentId, controller.signal);
    await waitFor(() => peers.size > 0, '慢路径已经开始握手');
    controller.abort();
    await assert.rejects(pending);
    await waitFor(() => peers.size === 0, '取消后释放连接');
  } finally {
    stalled.close();
    for (const peer of peers) peer.destroy();
    await f.close();
  }
});

it('FR-RMT-16 恢复前台时发现路径无响应，即便 TCP 没断也能恢复到直连', async () => {
  const f = await setup();
  const peers = new Map<Socket, Socket>();
  const relay = createServer(client => {
    const remote = connect(Number(new URL(f.url).port), '127.0.0.1');
    peers.set(client, remote);
    client.pipe(remote).pipe(client);
    client.on('error', () => client.destroy());
    remote.on('error', () => remote.destroy());
    client.on('close', () => { peers.delete(client); remote.destroy(); });
    remote.on('close', () => client.destroy());
  });
  try {
    await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve));
    const address = relay.address();
    assert.ok(address && typeof address !== 'string');
    const preferred = 'ws://127.0.0.1:' + address.port + '/rpc';
    const grant = await f.admin.call('env.pair.create', { role: 'viewer' });
    const store = createCredentialStore(f.backing);
    await pairBrowser(f.url, f.host, store, grant.code, '弱网测试');
    const device = await store.load();
    assert.ok(device);
    await store.save({ ...device, routes: [{ url: preferred, priority: 0 }] });
    const { live } = await f.open();
    assert.equal(live.deviceRoutes?.current(), preferred);
    assert.equal(peers.size, 1);
    // 只丢弃下行数据，保持 TCP 和服务端 WebSocket 打开。
    for (const [client, remote] of peers) {
      remote.unpipe(client);
      remote.resume();
    }
    live.resume?.();
    live.resume?.();
    await waitFor(() => live.deviceRoutes?.current() === f.url && live.connectionState === 'online', '静默掉线恢复', 14000);
    assert.equal(live.session?.id, device.sessionId);
    assert.deepEqual((await live.call('thread.list', {})).threads, []);
    live.close();
    live.resume?.();
    assert.equal(live.connectionState, 'offline');
  } finally {
    relay.close();
    for (const [client, remote] of peers) { client.destroy(); remote.destroy(); }
    await f.close();
  }
});
