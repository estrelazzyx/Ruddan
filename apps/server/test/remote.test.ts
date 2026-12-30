/**
 * 远程这一条链路：配对、票据、握手、按会话的作用域办事、吊销、访客链接，以及本机的一次性调用。
 * 远程网关在测试里绑回环地址；它把连到自己身上的连接一律当远程连接处理，所以流程与正式运行时相同。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { WebSocket } from 'ws';
import { LOCAL_CONNECTION_SCOPES, type SessionInfo } from '@marina/contracts';
import { createProof, generateDeviceKeyPair } from '@marina/remote-auth';
import { createApp, type App } from '../src/app.ts';
import { HANDSHAKE_TIMEOUT_MS, MAX_PENDING_HANDSHAKES } from '../src/remote/policy.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { tempDir, waitFor } from './helpers.ts';

interface Frame {
  id?: number;
  method?: string;
  params?: { scopes?: string[]; sessionId?: string | null; environmentId?: string; type?: string; [key: string]: unknown };
  result?: Record<string, unknown>;
  error?: { code: string; message: string; data?: unknown };
}

/** 假的定时器：握手限时什么时候到由测试说了算。 */
function fakeTimers(): { timers: Map<number, { callback: () => void; delayMs: number }>; remoteTimers: { setTimer: (callback: () => void, delayMs: number) => unknown; clearTimer: (handle: unknown) => void } } {
  const timers = new Map<number, { callback: () => void; delayMs: number }>();
  let last = 0;
  return {
    timers,
    remoteTimers: {
      setTimer: (callback, delayMs) => {
        last += 1;
        timers.set(last, { callback, delayMs });
        return last;
      },
      clearTimer: (handle) => {
        timers.delete(handle as number);
      },
    },
  };
}

interface Booted {
  app: App;
  dir: string;
  fake: FakeAdapter;
  /** 本机监听的地址。 */
  local: string;
  /** 远程网关的 WebSocket 地址。 */
  remote: string;
  timers: Map<number, { callback: () => void; delayMs: number }>;
  localConn: Connection;
}

/** 起一个服务，本机与远程网关都监听回环地址上的任意端口。 */
async function boot(prefix: string, remoteOrigins: string[] = [], now = Date.now): Promise<Booted> {
  const dir = tempDir(prefix);
  const fake = new FakeAdapter();
  const { timers, remoteTimers } = fakeTimers();
  const app = createApp({
    dataDir: dir,
    adapters: new Map([['fake', fake]]),
    knownBinaries: [],
    remoteBind: '127.0.0.1',
    remotePort: 0,
    remoteTimers: { ...remoteTimers, now },
    remoteOrigins,
    idleReclaim: false,
  });
  const local = await app.listen(0);
  const gateway = await app.remote.listen();
  const localConn: Connection = {
    scopes: LOCAL_CONNECTION_SCOPES,
    catchUp: () => undefined,
    follow: () => undefined,
    unfollow: () => true,
  };
  return { app, dir, fake, local: local.url, remote: `ws://127.0.0.1:${gateway.port}/rpc`, timers, localConn };
}

const call = (booted: Booted, method: string, params: unknown): Promise<unknown> => dispatch(booted.app.ctx, booted.localConn, method, params);

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string; data?: unknown }> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof Object && 'code' in error, `不是带错误码的失败：${String(error)}`);
    return error as { code: string; message: string; data?: unknown };
  }
  throw new Error('这次调用本该被拒绝');
}

/** 一条远程连接。 */
class Client {
  readonly frames: Frame[] = [];
  closed: { code: number; reason: string } | null = null;
  readonly done: Promise<void>;
  private nextId = 0;

  readonly ws: WebSocket;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.done = new Promise((resolve) => {
      ws.on('close', (code, reason) => {
        this.closed = { code, reason: reason.toString() };
        resolve();
      });
    });
  }

  static async open(address: string, headers: Record<string, string> = {}): Promise<Client> {
    const ws = new WebSocket(address, { headers });
    const client = new Client(ws);
    ws.on('message', (data) => {
      client.frames.push(JSON.parse(data.toString()) as Frame);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (error) => reject(error));
    });
    return client;
  }

  helloCount(): number {
    return this.frames.filter((frame) => frame.method === 'hello').length;
  }

  /** 等到第 n 次 hello（从 1 数）并把它交出来。 */
  async hello(nth = 1): Promise<Frame> {
    await waitFor(() => this.helloCount() >= nth, `第 ${nth} 次 hello`);
    return this.frames.filter((frame) => frame.method === 'hello')[nth - 1] as Frame;
  }

  async call(method: string, params: unknown): Promise<Frame> {
    const id = ++this.nextId;
    this.ws.send(JSON.stringify({ id, method, params }));
    await waitFor(() => this.frames.some((frame) => frame.id === id), `等 ${method} 的答复`);
    return this.frames.find((frame) => frame.id === id) as Frame;
  }

  end(): void {
    this.ws.terminate();
  }
}

/** 设备的证明密钥对。 */
type DeviceKeys = ReturnType<typeof generateDeviceKeyPair>;

/** 走一遍完整的配对与握手：配对码 → 令牌 → 票据 → session.open。 */
async function pair(booted: Booted, options: { name?: string; role?: 'viewer' | 'responder' | 'controller' } = {}): Promise<{ client: Client; session: SessionInfo; token: string; keys: DeviceKeys }> {
  const grant = (await call(booted, 'env.pair.create', { role: options.role ?? 'viewer' })) as { code: string };
  const keys = generateDeviceKeyPair();
  const client = await Client.open(booted.remote);
  const first = await client.hello();
  assert.deepEqual(first.params?.scopes, [], '握手之前没有任何作用域');
  const redeemed = await client.call('env.pair.redeem', { code: grant.code, device: { name: options.name ?? '测试设备', publicKey: keys.publicKey } });
  assert.equal(redeemed.error, undefined, JSON.stringify(redeemed.error));
  const { session, token } = redeemed.result as { session: SessionInfo; token: string };
  await openSession(client, session.id, token, keys);
  return { client, session, token, keys };
}

/** 用令牌换票据并交给服务端。 */
async function openSession(client: Client, sessionId: string, token: string, keys: DeviceKeys): Promise<Frame> {
  const nonce = randomUUID();
  const issuedAt = Date.now();
  const ticket = await client.call('session.ticket', {
    token,
    proof: { nonce, issuedAt, signature: createProof(keys.privateKey, { sessionId, nonce, issuedAt }) },
  });
  assert.equal(ticket.error, undefined, JSON.stringify(ticket.error));
  const opened = await client.call('session.open', { ticket: (ticket.result as { ticket: string }).ticket });
  assert.equal(opened.error, undefined, JSON.stringify(opened.error));
  return opened;
}

/** 目前还挂着的握手限时器。 */
const handshakeTimers = (booted: Booted): number => [...booted.timers.values()].filter((timer) => timer.delayMs === HANDSHAKE_TIMEOUT_MS).length;

it('FR-ENV-05：默认只监听回环地址；开启网络访问要二次确认，开了远程网关才监听，关了就停', async () => {
  const dir = tempDir('remote-toggle');
  const app = createApp({ dataDir: dir, adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [], remoteBind: '127.0.0.1', remotePort: 0, idleReclaim: false });
  const conn: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
  try {
    await app.listen(0);
    assert.equal(app.getStatus().networkAccess, false);
    assert.equal(Boolean(app.remote.address), false, '默认不监听，别的设备连不上');
    assert.equal(app.getStatus().remote, null);

    const first = await refusal(dispatch(app.ctx, conn, 'settings.update', { patch: { networkAccess: true } }));
    assert.equal(first.code, 'confirmation_required', '开启网络访问必须由人明确确认');
    assert.equal(Boolean(app.remote.address), false, '没确认就不开');
    await dispatch(app.ctx, conn, 'settings.update', { patch: { networkAccess: true }, confirmToken: (first.data as { confirmToken: string }).confirmToken });
    await waitFor(() => app.remote.address !== null, '远程网关启动');
    const status = app.getStatus();
    assert.equal(status.networkAccess, true);
    assert.equal(status.remote?.port, app.remote.address?.port, '界面上要能告诉人地址');
    assert.ok(Array.isArray(status.remote?.urls));
    const reachable = await Client.open(`ws://127.0.0.1:${app.remote.address?.port}/rpc`);
    await reachable.hello();
    reachable.end();

    const off = await refusal(dispatch(app.ctx, conn, 'settings.update', { patch: { networkAccess: false } }));
    assert.equal(off.code, 'confirmation_required', '关掉也要确认，免得被误触');
    await dispatch(app.ctx, conn, 'settings.update', { patch: { networkAccess: false }, confirmToken: (off.data as { confirmToken: string }).confirmToken });
    await waitFor(() => app.remote.address === null, '远程网关停下');
    assert.equal(app.getStatus().remote, null);
    await assert.rejects(Client.open(`ws://127.0.0.1:${status.remote?.port}/rpc`), '停了之后连不上');
    // 本机界面照常可用。
    const still = await dispatch(app.ctx, conn, 'env.status', {});
    assert.equal((still as { environmentId: string }).environmentId, app.getStatus().environmentId);
  } finally {
    await app.close();
  }
});

it('FR-RMT-06、07：握手之前只能调白名单里的方法；调白名单之外的会被拒并断开', async () => {
  const booted = await boot('remote-allow');
  try {
    const client = await Client.open(booted.remote);
    const hello = await client.hello();
    assert.equal(hello.params?.sessionId, null);
    assert.deepEqual(hello.params?.scopes, []);
    const described = await client.call('env.describe', {});
    assert.equal((described.result as { environmentId: string }).environmentId, booted.app.getStatus().environmentId, '连上先确认对方是不是预期的环境');

    const denied = await client.call('thread.list', {});
    assert.equal(denied.error?.code, 'unauthorized');
    await client.done;
    assert.equal(client.closed?.code, 4001, '以“未鉴权”关闭');

    // 猜方法名也不给猜：没接入的、不存在的一样是未鉴权。
    const snoop = await Client.open(booted.remote);
    await snoop.hello();
    const hidden = await snoop.call('git.push', {});
    assert.equal(hidden.error?.code, 'unauthorized');
    await snoop.done;
    assert.equal(snoop.closed?.code, 4001);
  } finally {
    await booted.app.close();
  }
});

it('FR-RMT-07：10 秒内没完成握手就断开；握手前的单帧有大小上限；握手之后不再有时限', async () => {
  const booted = await boot('remote-limits');
  try {
    const slow = await Client.open(booted.remote);
    await slow.hello();
    assert.equal(handshakeTimers(booted), 1, '连上就开始计时');
    const timer = [...booted.timers.values()].find((candidate) => candidate.delayMs === HANDSHAKE_TIMEOUT_MS);
    assert.ok(timer);
    timer.callback();
    await slow.done;
    assert.equal(slow.closed?.code, 4001);
    assert.ok(slow.closed?.reason.includes('握手超时'), slow.closed?.reason);

    const big = await Client.open(booted.remote);
    await big.hello();
    big.ws.send(JSON.stringify({ id: 1, method: 'env.describe', params: { padding: 'x'.repeat(17 * 1024) } }));
    await big.done;
    assert.equal(big.closed?.code, 4001, '握手前塞进 17 KiB 直接断开');
    assert.equal(big.frames.some((frame) => frame.id === 1), false, '不解析也不答复');

    // 白名单里的方法在握手前照常可用，不受限时之外的限制。
    const paired = await pair(booted);
    assert.equal(handshakeTimers(booted), 0, '握手一通过就撤掉限时');
    const after = await paired.client.call('thread.list', {});
    assert.equal(after.error, undefined, JSON.stringify(after.error));
    assert.equal(paired.client.closed, null);
    paired.client.end();
  } finally {
    await booted.app.close();
  }
});

it('同时等待握手的连接有上限：超出的立刻拒绝，已经握手通过的不占位置', async () => {
  const booted = await boot('remote-cap');
  const clients: Client[] = [];
  try {
    for (let index = 0; index < MAX_PENDING_HANDSHAKES; index += 1) {
      const client = await Client.open(booted.remote);
      await client.hello();
      clients.push(client);
    }
    const over = await Client.open(booted.remote);
    await over.done;
    assert.equal(over.closed?.code, 4001, '第 33 条连上就被拒');
    assert.equal(over.helloCount(), 0);
    assert.equal(booted.app.remote.pendingHandshakes, MAX_PENDING_HANDSHAKES);
    // 腾出一条的位置，下一条就能进。
    clients.pop()?.end();
    await waitFor(() => booted.app.remote.pendingHandshakes < MAX_PENDING_HANDSHAKES, '等一条断开');
    const next = await Client.open(booted.remote);
    await next.hello();
    clients.push(next);
    assert.equal(next.closed, null);
  } finally {
    for (const client of clients) client.end();
    await booted.app.close();
  }
});

it('FR-RMT-04、05、07：配对码换令牌，令牌换票据，票据交给 session.open；之后按会话的作用域办事，并再收到一次 hello', async () => {
  const booted = await boot('remote-pair');
  let client: Client | undefined;
  try {
    const { client: paired, session } = await pair(booted, { role: 'responder', name: '我的手机' });
    client = paired;
    const second = await paired.hello(2);
    assert.equal(second.params?.sessionId, session.id, '以第二次 hello 为准');
    assert.deepEqual([...(second.params?.scopes ?? [])].sort(), [...session.scopes].sort());

    const listed = await paired.call('thread.list', {});
    assert.ok(Array.isArray((listed.result as { threads: unknown[] }).threads), JSON.stringify(listed.error));
    // 可回复的角色没有“操作终端”的作用域：往会话里写输入要单独的那一项。
    const write = await paired.call('thread.send', { threadId: '不存在', text: '你好' });
    assert.equal(write.error?.code, 'permission_denied');
    assert.equal(paired.closed, null, '作用域不够只是这一次调用被拒，连接不断');

    // 票据是一次性的；错票、重放都不给过，连接保持未鉴权。
    const other = await Client.open(booted.remote);
    const wrong = await other.call('session.open', { ticket: 'not-a-ticket' });
    assert.equal(wrong.error?.code, 'invalid_ticket');
    assert.equal(other.closed, null);
    const again = await other.call('session.open', { ticket: 'still-not-a-ticket' });
    assert.equal(again.error?.code, 'invalid_ticket');
    other.end();

    const devices = await call(booted, 'session.list', {});
    const list = devices as { devices: { name: string; state: string; role: string }[]; sessions: { id: string }[] };
    assert.equal(list.devices[0]?.name, '我的手机');
    assert.equal(list.devices[0]?.state, 'active');
    assert.equal(list.devices[0]?.role, 'responder');
    assert.ok(list.sessions.some((entry) => entry.id === session.id));
  } finally {
    client?.end();
    await booted.app.close();
  }
});

it('FR-RMT-09：吊销会话或设备，对应的连接立刻断开；全部吊销断开所有远程连接；本机连接不受影响', async () => {
  const booted = await boot('remote-revoke');
  try {
    const first = await pair(booted, { name: '平板' });
    const second = await pair(booted, { name: '手机' });
    const third = await pair(booted, { name: '另一台' });
    assert.equal(booted.app.remote.authenticated, 3);

    booted.app.auth.revokeSession(first.session.id);
    assert.equal(booted.app.remote.authenticated, 2, '吊销立即生效，不依赖 WebSocket 的关闭握手');
    await first.client.done;
    assert.equal(first.client.closed?.code, 4003);
    assert.equal(booted.app.remote.authenticated, 2);
    assert.equal(Boolean(second.client.closed), false, '别的设备的连接不受影响');

    booted.app.auth.revokeDevice(second.session.deviceId as string);
    await second.client.done;
    assert.equal(second.client.closed?.code, 4003);

    booted.app.auth.revokeAll();
    await third.client.done;
    assert.equal(third.client.closed?.code, 4003);
    assert.equal(booted.app.remote.authenticated, 0);
    // 被吊销的设备拿着原来的令牌也换不到票据。
    const lockedOut = await Client.open(booted.remote);
    const denied = await lockedOut.call('session.ticket', { token: third.token, proof: { nonce: randomUUID(), issuedAt: Date.now(), signature: 'x' } });
    assert.equal(denied.error?.code, 'unauthorized', JSON.stringify(denied.error));
    lockedOut.end();
    assert.equal((await call(booted, 'thread.list', {})) !== undefined, true, '本机连接照常');
  } finally {
    await booted.app.close();
  }
});

it('FR-RMT-05：作用域变了，连接以 4004 断开；重新握手后按收窄之后的作用域办事', async () => {
  const booted = await boot('remote-narrow');
  try {
    const { client, session, token, keys } = await pair(booted, { role: 'responder' });
    const narrowed = await call(booted, 'session.narrow', { sessionId: session.id, scopes: ['thread:read'] });
    assert.deepEqual((narrowed as { session: SessionInfo }).session.scopes, ['thread:read']);
    await client.done;
    assert.equal(client.closed?.code, 4004);

    // 会话自己不能把自己放大。
    const widen = await refusal(call(booted, 'session.narrow', { sessionId: session.id, scopes: ['thread:read', 'thread:write'] }));
    assert.equal(widen.code, 'scope_escalation');

    const fresh = await Client.open(booted.remote);
    await fresh.hello();
    await openSession(fresh, session.id, token, keys);
    const hello = await fresh.hello(2);
    assert.deepEqual(hello.params?.scopes, ['thread:read'], '新连接按收窄之后的作用域来');
    const write = await fresh.call('thread.send', { threadId: '不存在', text: '你好' });
    assert.equal(write.error?.code, 'permission_denied', '原来能发的现在发不了');
    fresh.end();
  } finally {
    await booted.app.close();
  }
});

it('FR-RMT-10：访客链接只能看被分享的那一个线程；关闭分享即失效', async () => {
  const booted = await boot('remote-guest');
  let guest: Client | undefined;
  try {
    const shared = await dispatch(booted.app.ctx, booted.localConn, 'thread.create', { commandId: 'shared', driverId: 'fake', command: [process.execPath], cwd: booted.dir });
    const secret = await dispatch(booted.app.ctx, booted.localConn, 'thread.create', { commandId: 'secret', driverId: 'fake', command: [process.execPath], cwd: booted.dir });
    const sharedId = (shared as { thread: { id: string } }).thread.id;
    const secretId = (secret as { thread: { id: string } }).thread.id;
    const link = (await call(booted, 'guest.create', { threadId: sharedId })) as { id: string; token: string; threadId: string; expiresAt: number };
    assert.equal(link.threadId, sharedId);
    assert.ok(link.expiresAt > Date.now());

    guest = await Client.open(booted.remote);
    await guest.hello();
    const ticket = await guest.call('session.ticket', { token: link.token });
    assert.equal(ticket.error, undefined, JSON.stringify(ticket.error));
    const opened = await guest.call('session.open', { ticket: (ticket.result as { ticket: string }).ticket });
    assert.equal(opened.error, undefined, JSON.stringify(opened.error));
    const hello = await guest.hello(2);
    assert.deepEqual(hello.params?.scopes, ['thread:read'], '访客只有只读作用域');

    const own = await guest.call('thread.history', { threadId: sharedId });
    assert.ok(Array.isArray((own.result as { events: unknown[] }).events), JSON.stringify(own.error));
    const other = await guest.call('thread.history', { threadId: secretId });
    assert.equal(other.error?.code, 'unauthorized');
    const list = await guest.call('thread.list', {});
    assert.deepEqual((list.result as { threads: { id: string }[] }).threads.map((thread) => thread.id), [sharedId]);
    const write = await guest.call('thread.send', { threadId: sharedId, text: '替我发一句' });
    assert.equal(write.error?.code, 'permission_denied');

    await call(booted, 'guest.close', { id: link.id });
    await guest.done;
    assert.equal(guest.closed?.code, 4003, '关闭分享即失效');
  } finally {
    guest?.end();
    await booted.app.close();
  }
});

it('网页来源的限制：别的网页打不开远程网关的连接；授权不来自 Host 或 Origin', async () => {
  const origin = 'https://device.example';
  const booted = await boot('remote-origin', [origin]);
  const port = booted.app.remote.address?.port ?? 0;
  try {
    await assert.rejects(Client.open(booted.remote, { origin: 'http://evil.example' }), /403/);
    const allowed = await Client.open(booted.remote, { origin });
    await allowed.hello();
    assert.equal((await allowed.call('thread.list', {})).error?.code, 'unauthorized');
    await allowed.done;
    await assert.rejects(Client.open(booted.local.replace('http:', 'ws:') + '/rpc', { origin }), /403/);
    const sameOrigin = await Client.open(booted.remote, { origin: `http://127.0.0.1:${port}` });
    await sameOrigin.hello();
    // 就算来源看着没问题，没握手照样什么都做不了。
    const denied = await sameOrigin.call('thread.list', {});
    assert.equal(denied.error?.code, 'unauthorized');
    await sameOrigin.done;
  } finally {
    await booted.app.close();
  }
});

it('配对与会话各方法在本机连接上的行为；参数不对就拒；错误信息里不回显配对码', async () => {
  const booted = await boot('remote-methods');
  try {
    const bad = await refusal(call(booted, 'env.pair.create', { role: 'admin' }));
    assert.equal(bad.code, 'invalid_params');
    const unknownScope = await refusal(call(booted, 'env.pair.create', { scopes: ['not-a-scope'] }));
    assert.equal(unknownScope.code, 'invalid_params');
    // 本机连接不能把作用域授得比自己持有的还多。
    const tooWide = await refusal(call(booted, 'env.pair.create', { scopes: ['thread:write', 'made-up'] }));
    assert.equal(tooWide.code, 'invalid_params');

    const keys = generateDeviceKeyPair();
    const wrongCode = 'WRONGCODE00';
    const wrong = await refusal(call(booted, 'env.pair.redeem', { code: wrongCode, device: { name: 'x', publicKey: keys.publicKey } }));
    assert.equal(wrong.code, 'invalid_code');
    assert.equal(wrong.message.includes(wrongCode), false, '配对码不进错误信息');

    // 本机连接不需要握手。
    const noHandshake = await refusal(call(booted, 'session.open', { ticket: 'anything' }));
    assert.equal(noHandshake.code, 'unsupported');

    // 待审批的设备：批准之后才能用认领凭据换到正式令牌。
    const grant = (await call(booted, 'env.pair.create', { requireApproval: true })) as { code: string };
    const pending = (await call(booted, 'env.pair.redeem', { code: grant.code, device: { name: '新平板', publicKey: keys.publicKey } })) as {
      device: { id: string; state: string };
      session: SessionInfo | null;
      pendingToken: string | null;
    };
    assert.equal(pending.session, null, '还没批准，没有会话');
    assert.equal(pending.device.state, 'pending');
    const tooEarly = await refusal(call(booted, 'env.pair.claim', { pendingToken: pending.pendingToken ?? '' }));
    assert.equal(tooEarly.code, 'device_pending');
    const approved = (await call(booted, 'session.approveDevice', { deviceId: pending.device.id })) as { device: { state: string } };
    assert.equal(approved.device.state, 'active');
    const claimed = (await call(booted, 'env.pair.claim', { pendingToken: pending.pendingToken ?? '' })) as { token: string | null; session: SessionInfo };
    assert.ok(typeof claimed.token === 'string' && claimed.token.length > 20);
    assert.equal(claimed.session.kind, 'device');

    // 调整设备角色只能在配对时授予的范围内。
    const widened = await refusal(call(booted, 'session.updateDevice', { deviceId: pending.device.id, scopes: ['thread:write', 'terminal:operate', 'settings:write'] }));
    assert.equal(widened.code, 'scope_escalation');
    const changed = (await call(booted, 'session.updateDevice', { deviceId: pending.device.id, role: 'responder' })) as { device: { role: string } };
    assert.equal(changed.device.role, 'responder');

    const rejected = await refusal(call(booted, 'session.approveDevice', { deviceId: '不存在' }));
    assert.equal(rejected.code, 'not_found');
    const missingThread = await refusal(call(booted, 'guest.create', { threadId: '不存在' }));
    assert.equal(missingThread.code, 'not_found');
    const noGuestLink = await refusal(call(booted, 'guest.close', { id: '不存在' }));
    assert.equal(noGuestLink.code, 'not_found');

    const revoked = await call(booted, 'session.revokeAll', {});
    assert.equal((revoked as { accepted: boolean }).accepted, true);
    assert.equal(booted.app.auth.listDevices().every((device) => device.state === 'revoked'), true);
  } finally {
    await booted.app.close();
  }
});

it('本机的一次性调用 POST /api/rpc：脚本可用；别的网页发不出；远程网关上没有', async () => {
  const booted = await boot('remote-http');
  const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  try {
    const ok = await fetch(`${booted.local}/api/rpc`, json({ method: 'env.status', params: {} }));
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { result: { environmentId: string } };
    assert.equal(body.result.environmentId, booted.app.getStatus().environmentId);

    const failed = (await (await fetch(`${booted.local}/api/rpc`, json({ method: 'no.such.method' }))).json()) as { error: { code: string } };
    assert.equal(failed.error.code, 'method_not_found');

    const evil = await fetch(`${booted.local}/api/rpc`, json({ method: 'thread.list' }, { origin: 'http://evil.example' }));
    assert.equal(evil.status, 403, '别的网页发来的拒收');
    const plain = await fetch(`${booted.local}/api/rpc`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"method":"thread.list"}' });
    assert.equal(plain.status, 415, '不是 JSON 的拒收：跨源的 JSON 请求会先发预检，而这里不答预检');
    const get = await fetch(`${booted.local}/api/rpc`);
    assert.equal(get.status, 405);

    const gatewayPort = booted.app.remote.address?.port ?? 0;
    const notHere = await fetch(`http://127.0.0.1:${gatewayPort}/api/rpc`, json({ method: 'env.status' }));
    assert.equal(notHere.status, 404, '远程网关上没有这个入口');
    const status = await fetch(`http://127.0.0.1:${gatewayPort}/api/status`);
    assert.equal(status.status, 404, '带本机路径的状态接口只在回环监听上有');
  } finally {
    await booted.app.close();
  }
});

it('配对记录与票据密钥落盘：服务重启后设备与会话还在，密钥还是同一把', async () => {
  const booted = await boot('remote-persist');
  const { client, session } = await pair(booted, { name: '留下来的设备' });
  client.end();
  const keyFile = join(booted.dir, 'ticket-key');
  const keyBefore = readFileSync(keyFile, 'utf8');
  await booted.app.close();

  const reopened = createApp({ dataDir: booted.dir, adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [], remoteBind: '127.0.0.1', remotePort: 0, idleReclaim: false });
  try {
    assert.equal(readFileSync(keyFile, 'utf8'), keyBefore, '密钥没有被重新生成');
    assert.equal(reopened.auth.listDevices()[0]?.name, '留下来的设备');
    assert.ok(reopened.auth.listSessions().some((entry) => entry.id === session.id));
    assert.equal(reopened.auth.isSessionValid(session.id), true);
  } finally {
    await reopened.close();
  }
});

it('FR-RMT-06：握手前不推送线程或待办通知，普通只读订阅收不到终端内容', async () => {
  const booted = await boot('remote-events');
  const pending = await Client.open(booted.remote);
  const viewer = await pair(booted);
  const controller = await pair(booted, { role: 'controller' });
  try {
    await pending.hello();
    const { thread } = await call(booted, 'thread.create', { commandId: 'evt', driverId: 'fake', command: [process.execPath], cwd: booted.dir }) as { thread: { id: string } };
    const threadId = thread.id;
    for (const client of [viewer.client, controller.client]) {
      assert.equal((await client.call('thread.subscribe', { threadId })).error, undefined);
    }
    await call(booted, 'thread.send', { threadId, clientMessageId: 'ask', text: 'ask-question' });
    booted.app.orchestrator.output.append(threadId, Buffer.from('terminal-only'), Date.now());
    // 在同一个套接字上等下一次响应，之前的帧此时都应已送达。
    for (const client of [pending, viewer.client, controller.client]) await client.call('env.describe', {});
    assert.equal(pending.frames.some((frame) => frame.method === 'event' || frame.method === 'output'), false);
    assert.ok(viewer.client.frames.some((frame) => frame.params?.type === 'inbox.changed'));
    assert.equal(viewer.client.frames.some((frame) => frame.method === 'output'), false);
    assert.ok(controller.client.frames.some((frame) => frame.method === 'output'));
  } finally {
    pending.end();
    viewer.client.end();
    controller.client.end();
    await booted.app.close();
  }
});

it('FR-RMT-16 空闲探测不延长会话，实际请求仍记为活动', async t => {
  let now = Date.now();
  const f = await boot('probe-idle', [], () => now);
  try {
    const { client, session } = await pair(f);
    const touch = t.mock.method(f.app.auth, 'touch');
    now += 70_000;
    assert.equal((await client.call('env.describe', {})).error, undefined);
    assert.equal(touch.mock.callCount(), 0);
    assert.equal((await client.call('thread.list', {})).error, undefined);
    assert.equal(touch.mock.callCount(), 1);
    assert.equal(touch.mock.calls[0]?.arguments[0], session.id);
    client.end();
  } finally { await f.app.close(); }
});
