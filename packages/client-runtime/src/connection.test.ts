import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createBackoff } from './backoff.ts';
import { createConnection, type ConnectionOptions } from './connection.ts';
import { createFakeClock, type FakeClock } from './fake-clock.ts';
import { createMemoryLink, createMemoryRpcServer, type MemoryLink } from './memory-transport.ts';
import { PortError } from './types.ts';

interface Call {
  link: number;
  method: string;
  params: unknown;
}

function harness(
  options: {
    failDials?: number;
    probe?: ConnectionOptions['probe'];
    handshakeTimeoutMs?: number;
    handshake?: ConnectionOptions['handshake'];
    respond?: (method: string, params: unknown) => unknown;
  } = {},
) {
  const clock = createFakeClock();
  const calls: Call[] = [];
  const links: MemoryLink[] = [];
  const retryAt: number[] = [];
  let dials = 0;
  // 退避可精确断言：500、1000、2000、4000、4000……
  const backoff = createBackoff({ baseMs: 1000, capMs: 8000, random: () => 0.5 });
  const connection = createConnection({
    dial: async () => {
      dials += 1;
      const index = dials;
      if (index <= (options.failDials ?? 0)) throw new Error('连不上');
      const link = createMemoryLink();
      links.push(link);
      const server = createMemoryRpcServer(link.server);
      server.onRequest((method, params) => {
        calls.push({ link: index, method, params });
        if (options.respond !== undefined) return options.respond(method, params);
        if (method === 'never') return new Promise<never>(() => {});
        return { ok: method };
      });
      await link.client.open();
      return link.client;
    },
    handshake: options.handshake,
    probe: options.probe,
    handshakeTimeoutMs: options.handshakeTimeoutMs,
    backoff,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    autoConnect: false,
  });
  connection.onHealth((health) => {
    if (health.nextRetryAt !== null) retryAt.push(health.nextRetryAt);
  });
  return { connection, clock, calls, links, retryAt, dials: () => dials };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return '成功';
  } catch (error) {
    return error instanceof PortError ? error.code : String(error);
  }
}

async function connectOnce(h: ReturnType<typeof harness>): Promise<void> {
  h.connection.connect();
  await h.clock.flush();
}

function latestLink(links: MemoryLink[]): MemoryLink {
  const link = links[links.length - 1];
  if (link === undefined) throw new Error('还没有建立过连接');
  return link;
}

describe('连接管理：单一重试主体，带封顶指数退避（FR-RMT-16）', () => {
  it('连上：握手在传输打开之后、报告 connected 之前完成', async () => {
    const order: string[] = [];
    const h = harness({
      handshake: async ({ rpc, transport }) => {
        order.push(`握手（传输已打开：${transport.isOpen()}）`);
        await rpc.request('session.auth', { ticket: 'ok' });
      },
    });
    h.connection.onStatus((status) => order.push(status));
    await connectOnce(h);
    assert.deepEqual(order, ['connecting', '握手（传输已打开：true）', 'connected']);
    assert.equal(h.connection.health().state, 'connected');
    assert.equal(h.connection.health().failures, 0);
    assert.deepEqual(h.calls.map((call) => call.method), ['session.auth']);
  });

  it('连不上时进入退避：间隔按上限翻倍，到点自动重试，连上后归零', async () => {
    const h = harness({ failDials: 4 });
    const start = h.clock.now();
    await connectOnce(h);
    assert.equal(h.dials(), 1);
    assert.equal(h.connection.status, 'reconnecting');
    assert.equal(h.connection.health().failures, 1);
    assert.equal(h.connection.health().nextRetryAt, start + 500);

    await h.clock.advance(499);
    assert.equal(h.dials(), 1);
    await h.clock.advance(1);
    assert.equal(h.dials(), 2);
    await h.clock.advance(1000);
    assert.equal(h.dials(), 3);
    await h.clock.advance(2000);
    assert.equal(h.dials(), 4);
    await h.clock.advance(4000);
    assert.equal(h.dials(), 5);
    assert.equal(h.connection.status, 'connected');
    assert.equal(h.connection.health().failures, 0);
    assert.equal(h.retryAt.length, 4);
    assert.deepEqual(h.retryAt.map((at) => at - start), [500, 1500, 3500, 7500]);
    assert.equal(h.clock.pending(), 0);
  });

  it('同一时刻只有一个连接尝试：连着调用 connect 与 connectNow 不会并发拨号', async () => {
    const h = harness();
    h.connection.connect();
    h.connection.connect();
    h.connection.connectNow();
    await h.clock.flush();
    assert.equal(h.dials(), 1);
    assert.equal(h.links.length, 1);
  });

  it('connectNow 不等退避，并重置退避', async () => {
    const h = harness({ failDials: 3 });
    await connectOnce(h);
    await h.clock.advance(500);
    assert.equal(h.dials(), 2);
    assert.equal(h.clock.pending(), 1);
    h.connection.connectNow();
    await h.clock.flush();
    assert.equal(h.dials(), 3);
    h.connection.connectNow();
    await h.clock.flush();
    assert.equal(h.dials(), 4);
    assert.equal(h.connection.status, 'connected');
    assert.equal(h.clock.pending(), 0);
  });

  it('握手失败算这条连接失败，进入退避；握手通过之后才报告 connected', async () => {
    let handshakes = 0;
    const statuses: string[] = [];
    const h = harness({
      handshake: async () => {
        handshakes += 1;
        if (handshakes === 1) throw new Error('票据被拒');
      },
    });
    h.connection.onStatus((status) => statuses.push(status));
    await connectOnce(h);
    assert.equal(h.connection.status, 'reconnecting');
    assert.equal(h.connection.health().lastError, '票据被拒');
    await h.clock.advance(500);
    assert.equal(h.connection.status, 'connected');
    assert.equal(statuses.includes('connected'), true);
    // 第一条连接握手失败后就被关掉了。
    assert.equal(h.links[0]?.client.isOpen(), false);
    assert.equal(h.links[1]?.client.isOpen(), true);
  });

  it('每次新连接都报一次 connected', async () => {
    const h = harness();
    const statuses: string[] = [];
    h.connection.onStatus((status) => statuses.push(status));
    await connectOnce(h);
    latestLink(h.links).disconnect('server');
    await h.clock.flush();
    await h.clock.advance(500);
    assert.equal(statuses.filter((status) => status === 'connected').length, 2);
    assert.equal(h.links.length, 2);
  });

  it('主动关闭后不再重连；再调用 connect 可以恢复', async () => {
    const h = harness();
    await connectOnce(h);
    latestLink(h.links).disconnect('server');
    await h.clock.flush();
    assert.equal(h.connection.status, 'reconnecting');
    h.connection.close();
    assert.equal(h.connection.status, 'closed');
    await h.clock.advance(1_000_000);
    assert.equal(h.dials(), 1);
    assert.equal(h.clock.pending(), 0);
    await connectOnce(h);
    assert.equal(h.connection.status, 'connected');
    assert.equal(h.dials(), 2);
  });

  it('拨号过程中被关闭：拨通的那条连接立刻关掉，不再重试', async () => {
    const clock = createFakeClock();
    let dials = 0;
    const links: MemoryLink[] = [];
    const connection = createConnection({
      dial: async () => {
        dials += 1;
        const link = createMemoryLink();
        links.push(link);
        await link.client.open();
        return link.client;
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    connection.close();
    connection.connect();
    connection.close();
    await clock.flush();
    assert.equal(connection.status, 'closed');
    assert.equal(links[0]?.client.isOpen(), false);
    await clock.advance(100_000);
    assert.equal(dials, 1);
  });
});

describe('写调用不重放；没连上时立刻失败（FR-RMT-16）', () => {
  it('断线时写调用以 outcome_unknown 失败、读调用以 disconnected 失败，重连后不会自动再发', async () => {
    const h = harness();
    await connectOnce(h);
    const write = h.connection.call('never', { text: 'hi' }, 'write');
    const read = h.connection.call('never', {}, 'read');
    await h.clock.flush();
    latestLink(h.links).disconnect('server');
    assert.equal(await codeOf(write), 'outcome_unknown');
    assert.equal(await codeOf(read), 'disconnected');
    await h.clock.flush();
    await h.clock.advance(500);
    assert.equal(h.connection.status, 'connected');
    assert.equal(h.links.length, 2);
    assert.deepEqual(
      h.calls.map((call) => `${call.link}:${call.method}`),
      ['1:never', '1:never'],
    );
  });

  it('没连上时调用立刻以 offline 失败，不排队；连上之后也不会补发', async () => {
    const h = harness();
    assert.equal(await codeOf(h.connection.call('thread.send', {}, 'write')), 'offline');
    assert.equal(await codeOf(h.connection.call('thread.list')), 'offline');
    await connectOnce(h);
    assert.deepEqual(h.calls, []);
    assert.equal(await codeOf(h.connection.call('thread.list')), '成功');
  });

  it('服务端的错误码原样带回', async () => {
    const h = harness({
      respond: () => {
        throw Object.assign(new Error('没有权限'), { code: 'permission_denied' });
      },
    });
    await connectOnce(h);
    await assert.rejects(h.connection.call('thread.list'), (error: unknown) => {
      return error instanceof PortError && error.code === 'remote' && error.remoteCode === 'permission_denied' && error.message === '没有权限';
    });
  });
});

describe('传输健康与数据新鲜度分开呈现（FR-RMT-16）', () => {
  it('连着但一直没有帧：健康仍是已连接，lastFrameAt 不变；有帧来才更新', async () => {
    const clock: FakeClock = createFakeClock();
    const link = createMemoryLink();
    const server = createMemoryRpcServer(link.server);
    server.onRequest(() => ({}));
    const connection = createConnection({ dial: async () => { await link.client.open(); return link.client; }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    connection.connect();
    await clock.flush();
    const connectedAt = connection.health().lastConnectedAt;
    assert.equal(connection.health().state, 'connected');
    await clock.advance(10 * 60_000);
    assert.equal(connection.health().state, 'connected');
    assert.equal(connection.health().lastFrameAt, connectedAt);
    assert.equal(clock.now() - connection.health().lastFrameAt!, 10 * 60_000);
    server.notify('event', { threadId: 't', seq: 1 });
    await clock.flush();
    assert.equal(connection.health().lastFrameAt, clock.now());
  });
});

describe('FR-RMT-16 弱网探测与恢复', () => {
  const probe = { method: 'env.describe', idleMs: 10_000, timeoutMs: 6_000 };

  it('业务帧推迟探测，前台信号合并为一次检查，关闭后释放所有计时器', async () => {
    const h = harness({ probe });
    await connectOnce(h);
    await h.clock.advance(9000);
    await h.connection.call('thread.list');
    await h.clock.advance(9999);
    assert.equal(h.calls.length, 1);
    await h.clock.advance(1);
    assert.equal(h.calls[1]?.method, probe.method);
    h.connection.connectNow();
    h.connection.connectNow();
    await h.clock.flush();
    assert.equal(h.calls.length, 3);
    assert.equal(h.dials(), 1);
    h.connection.close();
    assert.equal(h.clock.pending(), 0);
  });

  it('没有断开通知也能切换，未确认的写入只发一次，旧超时不影响新连接', async () => {
    let failures = 0;
    const h = harness({ probe: { ...probe, method: 'never', onTimeout: () => failures++ } });
    await connectOnce(h);
    const result = codeOf(h.connection.call('never', {}, 'write'));
    await h.clock.advance(15999);
    assert.equal(h.connection.status, 'connected');
    await h.clock.advance(1);
    assert.equal(await result, 'outcome_unknown');
    assert.equal(h.connection.status, 'reconnecting');
    assert.equal(h.links[0]?.isConnected(), false);
    h.connection.connectNow();
    await h.clock.flush();
    await h.clock.advance(500);
    assert.equal(h.connection.status, 'connected');
    assert.equal(h.dials(), 2);
    assert.equal(h.calls.length, 2);
    assert.equal(failures, 1);
    h.connection.close();
    assert.equal(h.clock.pending(), 0);
  });

  it('握手无响应时释放路径，重连一次，旧握手晚到不干扰', async () => {
    let finish!: () => void;
    let first = true;
    const h = harness({ probe, handshakeTimeoutMs: 10_000, handshake: async () => {
      if (!first) return;
      first = false;
      await new Promise<void>(resolve => { finish = resolve; });
    } });
    await connectOnce(h);
    await h.clock.advance(10_500);
    assert.equal(h.dials(), 2);
    assert.equal(h.links[0]?.isConnected(), false);
    assert.equal(h.connection.status, 'connected');
    finish();
    await h.clock.flush();
    assert.equal(h.clock.pending(), 1);
    h.connection.close();
    assert.equal(h.clock.pending(), 0);
  });
});
