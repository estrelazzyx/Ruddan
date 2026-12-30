import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { createBackoff, createWebSocketTransport } from '@marina/client-runtime';
import { CLOSE_CODES, type SessionInfo } from '@marina/contracts';
import { createConnector, pairDevice, type Connector, type RemoteCredential, type Route } from './index.ts';
import { startFakeGateway, until, type FakeGateway } from './testing.ts';

const opened: FakeGateway[] = [];
const connectors: Connector[] = [];
after(async () => {
  for (const connector of connectors) connector.close();
  for (const gateway of opened) await gateway.close();
});

const gateway = async (options: Parameters<typeof startFakeGateway>[0] = {}): Promise<FakeGateway> => {
  const created = await startFakeGateway(options);
  opened.push(created);
  return created;
};

const route = (id: string, url: string | null, kind: Route['kind'] = 'lan', priority?: number): Route => ({
  id,
  environmentId: 'env-1',
  kind,
  url,
  ...(kind === 'ssh' ? { ssh: { host: 'home.example.com', user: 'me' } } : {}),
  ...(priority === undefined ? {} : { priority }),
  label: null,
});

const pair = async (server: FakeGateway): Promise<RemoteCredential> => {
  const { code } = server.createCode();
  const outcome = await pairDevice({ url: server.url, code, deviceName: '测试设备' });
  assert.ok(outcome.status === 'paired');
  return outcome.credential;
};

/** 重试间隔固定 20 毫秒：测试里要的是「会重试」，不是「退避算法」（那在 client-runtime 里测过）。 */
const quickBackoff = () => createBackoff({ baseMs: 40, capMs: 40, random: () => 0.5 });

const online = async (connector: Connector): Promise<void> => {
  assert.equal(await until(() => connector.state() === 'online'), true, `没有连上：${JSON.stringify(connector.info().lastFailure?.message ?? null)}`);
};

describe('连接器：一个环境的路由与凭据接到一条长连接上', () => {
  it('连上：作用域与会话取自第二次 hello；令牌在核对环境之后才发出；之后从 connection 调方法', async () => {
    const server = await gateway({ environmentId: 'env-1' });
    const credential = await pair(server);
    const before = server.requests.length;
    const connector = createConnector({
      environmentId: 'env-1',
      routes: () => [route('lan', server.url)],
      credential: () => credential,
      backoff: quickBackoff(),
      openTimeoutMs: 2_000,
    });
    connectors.push(connector);
    await online(connector);
    const info = connector.info();
    assert.equal(info.route?.id, 'lan');
    assert.equal(info.sessionId, credential.sessionId);
    const session = server.auth.listSessions()[0] as SessionInfo;
    assert.deepEqual([...info.scopes].sort(), [...session.scopes].sort());
    assert.equal(info.lastFailure, null);
    assert.deepEqual(info.attempts, []);
    assert.equal(info.clockOffsetMs < 2_000 && info.clockOffsetMs > -2_000, true);
    // 这条连接上的三步：先读环境描述，再换票据（这里才带令牌），再交票据。
    assert.deepEqual(
      server.requests.slice(before).map((request) => request.method),
      ['env.describe', 'session.ticket', 'session.open'],
    );
    assert.equal(server.helloCount(), 1 + 2, '配对那条连接一次 hello；长连接两次');
    assert.equal(await connector.connection.call('thread.list'), null, '握手之后可以调别的方法了');
    connector.close();
    assert.equal(connector.state(), 'closed');
  });

  it('第一条路由打不开就接着试下一条；连上的是哪条、前一条怎么不行，都如实记着', async () => {
    const server = await gateway({ environmentId: 'env-1' });
    const credential = await pair(server);
    const connector = createConnector({
      environmentId: 'env-1',
      routes: () => [route('dead', 'ws://127.0.0.1:1/rpc', 'lan', 0), route('lan', server.url, 'lan', 1)],
      credential: () => credential,
      backoff: quickBackoff(),
      openTimeoutMs: 2_000,
    });
    connectors.push(connector);
    await online(connector);
    assert.equal(connector.info().route?.id, 'lan');
    assert.deepEqual(connector.plan().preferred.map((item) => item.route.id), ['lan']);
    assert.deepEqual(connector.plan().fallback.map((item) => item.route.id), ['dead'], '打不开的那条在歇，但没被扔掉');
    connector.close();
  });

  it('地址背后换成了别的环境（例如路由器的地址被重新分给了另一台机器）：凭据不发给它，换下一条路由连上', async () => {
    const stranger = await gateway({ environmentId: 'env-other', name: '别人的机器' });
    const home = await gateway({ environmentId: 'env-1', name: '家里' });
    const credential = await pair(home);
    const connector = createConnector({
      environmentId: 'env-1',
      routes: () => [route('stale', stranger.url, 'lan', 0), route('tail', home.url, 'tailnet', 10)],
      credential: () => credential,
      backoff: quickBackoff(),
      openTimeoutMs: 2_000,
    });
    connectors.push(connector);
    await online(connector);
    assert.equal(connector.info().route?.id, 'tail');
    assert.deepEqual(
      stranger.requests.map((request) => request.method),
      ['env.describe'],
      '对那个陌生环境只读了环境描述：令牌、设备证明一概没有发过去',
    );
    assert.equal(JSON.stringify(stranger.requests).includes(credential.token), false);
    assert.equal(JSON.stringify(stranger.requests).includes(credential.privateKey), false);
    connector.close();
  });

  it('会话被吊销：长连接被断开，之后的状态是「要重新配对」，并且说明是凭据被拒而不是网络问题', async () => {
    const server = await gateway({ environmentId: 'env-1' });
    const credential = await pair(server);
    const connector = createConnector({
      environmentId: 'env-1',
      routes: () => [route('lan', server.url)],
      credential: () => credential,
      backoff: quickBackoff(),
      openTimeoutMs: 2_000,
    });
    connectors.push(connector);
    await online(connector);
    server.auth.revokeAll();
    server.disconnect(CLOSE_CODES.REVOKED, '吊销');
    assert.equal(await until(() => connector.state() === 'needs_pairing'), true, `状态是 ${connector.state()}`);
    const failure = connector.info().lastFailure;
    assert.ok(failure !== null);
    assert.equal(failure.code, 'session_rejected');
    assert.equal(failure.permanent, true);
    assert.match(failure.message, /重新配对/);
    assert.equal(failure.message.includes(credential.token), false);
    connector.close();
  });

  it('没有凭据：直接是「要重新配对」，一个包都不发', async () => {
    const server = await gateway({ environmentId: 'env-1' });
    const connector = createConnector({
      environmentId: 'env-1',
      routes: () => [route('lan', server.url)],
      credential: () => null,
      backoff: quickBackoff(),
    });
    connectors.push(connector);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(connector.state(), 'needs_pairing');
    assert.equal(server.helloCount(), 0);
    assert.deepEqual(server.requests, []);
    connector.close();
  });

  it('一条路由都没有、或者能用的都被跳过：unroutable，并说清楚为什么', async () => {
    const none = createConnector({ environmentId: 'env-1', routes: () => [], credential: () => ({}) as RemoteCredential, backoff: quickBackoff() });
    connectors.push(none);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(none.state(), 'unroutable');
    assert.match(none.info().lastFailure?.message ?? '', /还没有路由/);

    // 经 HTTPS 配对的设备，凭据里记着「不走明文」。唯一的一条路由是局域网明文：不拨。
    // 地址故意写一个连不上的：要是它真的去拨了，会等到超时而不是立刻得到「没有能用的路由」。
    const tls = await gateway({ facts: { loopback: false, tls: true } });
    const credential = await pair(tls);
    const dialAttempts: string[] = [];
    const connector = createConnector({
      environmentId: 'env-fake',
      routes: () => [route('lan', 'ws://10.255.255.254:47101/rpc')],
      credential: () => credential,
      backoff: quickBackoff(),
      createTransport: (url, openTimeoutMs) => {
        dialAttempts.push(url);
        return createWebSocketTransport(url, { openTimeoutMs });
      },
    });
    connectors.push(connector);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(connector.state(), 'unroutable');
    assert.match(connector.info().lastFailure?.message ?? '', /HTTPS 配对/);
    assert.deepEqual(dialAttempts, [], '明文路由上一个包都没发');
  });

  it('两端的线协议版本不一致：protocol_mismatch，重试没有用', async () => {
    const old = await gateway({ environmentId: 'env-1', protocol: 2 });
    const credential = { environmentId: 'env-1', token: 't'.repeat(40), publicKey: 'k', privateKey: 'k', sessionId: 's', minTransport: 'loopback', deviceId: 'd', deviceName: 'n', createdAt: 0 } as RemoteCredential;
    const connector = createConnector({
      environmentId: 'env-1',
      routes: () => [route('lan', old.url)],
      credential: () => credential,
      backoff: quickBackoff(),
      openTimeoutMs: 2_000,
    });
    connectors.push(connector);
    assert.equal(await until(() => connector.state() === 'protocol_mismatch'), true, `状态是 ${connector.state()}`);
    assert.equal(connector.info().lastFailure?.permanent, true);
    assert.deepEqual(old.requests, [], '版本对不上时不发任何东西');
    connector.close();
  });

  it('对方时钟快了 90 秒：设备证明按对方的时间签，照样连上；info 里报出时钟差', async () => {
    const skew = 90_000;
    const server = await gateway({ environmentId: 'env-1', now: () => Date.now() + skew });
    const credential = await pair(server);
    const connector = createConnector({
      environmentId: 'env-1',
      routes: () => [route('lan', server.url)],
      credential: () => credential,
      backoff: quickBackoff(),
      openTimeoutMs: 2_000,
    });
    connectors.push(connector);
    await online(connector);
    assert.ok(Math.abs(connector.info().clockOffsetMs - skew) < 2_000);
    connector.close();
  });

  it('SSH 路由：向隧道要地址；隧道没起来就记下原因、试下一条', async () => {
    const server = await gateway({ environmentId: 'env-1' });
    const credential = await pair(server);
    let tunnelUp = false;
    const connector = createConnector({
      environmentId: 'env-1',
      routes: () => [route('via-ssh', null, 'ssh', 0), route('lan', server.url, 'lan', 10)],
      credential: () => credential,
      tunnelUrl: async () => (tunnelUp ? server.url : null),
      backoff: quickBackoff(),
      openTimeoutMs: 2_000,
    });
    connectors.push(connector);
    await online(connector);
    assert.equal(connector.info().route?.id, 'lan', '隧道没起来，走的是局域网那一条');
    connector.close();

    tunnelUp = true;
    const again = createConnector({
      environmentId: 'env-1',
      routes: () => [route('via-ssh', null, 'ssh', 0), route('lan', server.url, 'lan', 10)],
      credential: () => credential,
      tunnelUrl: async () => server.url,
      backoff: quickBackoff(),
      openTimeoutMs: 2_000,
    });
    connectors.push(again);
    await online(again);
    assert.equal(again.info().route?.id, 'via-ssh');
    again.close();
  });

  it('运行中重新配对：凭据一换，下一轮就连上，不用重启', async () => {
    const server = await gateway({ environmentId: 'env-1' });
    let credential: RemoteCredential | null = await pair(server);
    const stale = credential;
    server.auth.revokeAll();
    const connector = createConnector({
      environmentId: 'env-1',
      routes: () => [route('lan', server.url)],
      credential: () => credential,
      backoff: quickBackoff(),
      openTimeoutMs: 2_000,
    });
    connectors.push(connector);
    assert.equal(await until(() => connector.state() === 'needs_pairing'), true);
    credential = await pair(server);
    assert.notEqual(credential.token, stale.token);
    await online(connector);
    assert.equal(connector.info().sessionId, credential.sessionId);
    connector.close();
  });

  it('状态与信息变化时通知；plan() 给出规划器此刻的决定', async () => {
    const server = await gateway({ environmentId: 'env-1' });
    const credential = await pair(server);
    const connector = createConnector({
      environmentId: 'env-1',
      routes: () => [route('lan', server.url, 'lan', 3)],
      credential: () => credential,
      backoff: quickBackoff(),
      openTimeoutMs: 2_000,
      autoConnect: false,
    });
    connectors.push(connector);
    assert.equal(connector.state(), 'closed', '没有自动连接之前是关着的');
    const states: string[] = [];
    let infos = 0;
    connector.onState((state) => states.push(state));
    connector.onInfo(() => {
      infos += 1;
    });
    connector.connect();
    await online(connector);
    assert.equal(states.at(-1), 'online');
    assert.ok(states.includes('connecting'));
    assert.ok(infos >= 1);
    assert.equal(connector.plan().preferred[0]?.priority, 3);
    connector.close();
    assert.equal(states.at(-1), 'closed');
  });
});
