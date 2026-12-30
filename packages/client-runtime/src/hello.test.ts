import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { METHOD_META, PROTOCOL_VERSION, type ServerHello, type SessionInfo } from '@marina/contracts';
import { createBackoff } from './backoff.ts';
import { createConnection } from './connection.ts';
import { createFakeClock } from './fake-clock.ts';
import {
  asHello,
  openSession,
  remoteHandshake,
  SESSION_OPEN_METHOD,
  waitForHello,
  type RemoteHandshakeResult,
  type RpcCaller,
} from './hello.ts';
import { createMemoryLink, createMemoryRpcServer, type MemoryLink, type MemoryRpcServer } from './memory-transport.ts';
import { PortError } from './types.ts';

const goodHello = (patch: Partial<ServerHello> = {}): ServerHello => ({
  protocol: PROTOCOL_VERSION,
  version: '0.0.1',
  environmentId: 'env-1',
  name: '书房的 Mac',
  scopes: ['thread:read', 'thread:write'],
  sessionId: 'sess-1',
  implemented: ['env.status', 'thread.list'],
  ...patch,
});

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return '（没有报错）';
  } catch (error) {
    return error instanceof PortError ? error.code : String(error);
  }
}

/**
 * 假服务端和真实服务端一样：连接一建立就把 hello 发出去，
 * 所以 hello 总是早于客户端登记处理器。
 */
function harness(options: { hello?: (dial: number) => ServerHello | null } = {}) {
  const clock = createFakeClock();
  const links: MemoryLink[] = [];
  const servers: MemoryRpcServer[] = [];
  const handshakeFailures: PortError[] = [];
  let hello: ServerHello | null = null;
  let dials = 0;
  const connection = createConnection({
    dial: async () => {
      dials += 1;
      const link = createMemoryLink();
      const server = createMemoryRpcServer(link.server);
      links.push(link);
      servers.push(server);
      const greeting = (options.hello ?? (() => goodHello()))(dials);
      if (greeting !== null) server.notify('hello', greeting);
      await link.client.open();
      return link.client;
    },
    handshake: async (context) => {
      try {
        hello = await waitForHello(context, { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
      } catch (error) {
        handshakeFailures.push(error instanceof PortError ? error : new PortError('handshake', String(error)));
        throw error;
      }
    },
    // 退避可精确断言：全抖动下随机数取 0.5，每次都是 500 毫秒。
    backoff: createBackoff({ baseMs: 1000, capMs: 1000, random: () => 0.5 }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    autoConnect: false,
  });
  return {
    connection,
    clock,
    links,
    servers,
    hello: () => hello,
    handshakeFailures,
    dials: () => dials,
  };
}

describe('握手：先等服务端的 hello', () => {
  it('hello 早于处理器到达也不会丢；拿到它之后连接才算连上', async () => {
    const h = harness();
    h.connection.connect();
    await h.clock.flush();
    assert.equal(h.connection.status, 'connected');
    assert.equal(h.hello()?.name, '书房的 Mac');
    assert.deepEqual(h.hello()?.implemented, ['env.status', 'thread.list']);
    assert.equal(h.handshakeFailures.length, 0);
    h.connection.close();
  });

  it('hello 只留下契约里的字段；形状不对就当没收到', () => {
    const extra = asHello({ ...goodHello(), 不该有的: 'x', scopes: [...goodHello().scopes] });
    assert.deepEqual(extra, goodHello());
    assert.equal(asHello(null), null);
    assert.equal(asHello({ ...goodHello(), protocol: 0 }), null);
    assert.equal(asHello({ ...goodHello(), environmentId: '' }), null);
    assert.equal(asHello({ ...goodHello(), scopes: 'thread:read' }), null);
    assert.equal(asHello({ ...goodHello(), implemented: ['env.status', 1] }), null);
    // 缺版本号与名字不算不合法：按空字符串处理，不替服务端编。
    assert.deepEqual(asHello({ ...goodHello(), version: undefined, name: undefined }), {
      ...goodHello(),
      version: '',
      name: '',
    });
  });

  it('协议版本不一致：握手失败并进入退避，原因如实记下', async () => {
    const h = harness({ hello: () => goodHello({ protocol: PROTOCOL_VERSION + 1 }) });
    h.connection.connect();
    await h.clock.flush();
    assert.equal(h.connection.status, 'reconnecting');
    assert.match(h.connection.health().lastError ?? '', /线协议是第 2 版/);
    assert.equal(h.handshakeFailures[0]?.code, 'handshake');
    h.connection.close();
  });

  it('服务端一直不发 hello：到时间算握手失败，之后照常退避重连', async () => {
    const h = harness({ hello: (dial) => (dial === 1 ? null : goodHello()) });
    h.connection.connect();
    await h.clock.flush();
    assert.equal(h.connection.status, 'connecting');
    await h.clock.advance(4_999);
    assert.equal(h.connection.status, 'connecting');
    await h.clock.advance(1);
    assert.equal(h.connection.status, 'reconnecting');
    assert.match(h.connection.health().lastError ?? '', /hello 超时/);
    // 退避 500 毫秒之后才拨下一条。
    await h.clock.advance(499);
    assert.equal(h.dials(), 1);
    await h.clock.advance(1);
    assert.equal(h.dials(), 2);
    assert.equal(h.connection.status, 'connected');
    h.connection.close();
  });

  it('握手还没完成对端就断开：握手立刻结束，不等到超时', async () => {
    const h = harness({ hello: (dial) => (dial === 1 ? null : goodHello()) });
    h.connection.connect();
    await h.clock.flush();
    h.links[0]?.disconnect('server');
    await h.clock.flush();
    assert.equal(h.connection.status, 'reconnecting');
    assert.equal(h.handshakeFailures.length, 1);
    assert.equal(h.handshakeFailures[0]?.code, 'disconnected');
    // 不必等到 hello 的 5 秒超时：退避 500 毫秒后就重拨。
    await h.clock.advance(500);
    assert.equal(h.connection.status, 'connected');
    assert.equal(h.dials(), 2);
    h.connection.close();
  });

  it('握手进行中用户关闭：握手立刻结束，之后还能重新连上', async () => {
    const h = harness({ hello: () => null });
    h.connection.connect();
    await h.clock.flush();
    assert.equal(h.connection.status, 'connecting');
    h.connection.close();
    await h.clock.flush();
    assert.equal(h.connection.status, 'closed');
    assert.equal(h.handshakeFailures[0]?.code, 'offline');
    // 等 hello 的定时器不再留着。
    assert.equal(h.clock.pending(), 0);
    h.connection.connect();
    await h.clock.flush();
    assert.equal(h.connection.status, 'connecting');
    assert.equal(h.dials(), 2);
    h.connection.close();
    await h.clock.flush();
    assert.equal(h.clock.pending(), 0);
  });

  it('握手自己不退出也拖不住重连：连接没了握手就算失败', async () => {
    const clock = createFakeClock();
    const links: MemoryLink[] = [];
    let stuck = 0;
    const connection = createConnection({
      dial: async () => {
        const link = createMemoryLink();
        createMemoryRpcServer(link.server).notify('hello', goodHello());
        await link.client.open();
        links.push(link);
        return link.client;
      },
      // 一个既不看 hello 也不看 closed 的握手：永远挂着。
      handshake: () => {
        stuck += 1;
        return new Promise<never>(() => {});
      },
      backoff: createBackoff({ baseMs: 1000, capMs: 1000, random: () => 0.5 }),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      autoConnect: false,
    });
    connection.connect();
    await clock.flush();
    assert.equal(connection.status, 'connecting');
    links[0]?.disconnect('server');
    await clock.flush();
    // 没有被那次握手拖住：照常进入退避，并且能拨下一条。
    assert.equal(connection.status, 'reconnecting');
    await clock.advance(500);
    assert.equal(stuck, 2);
    connection.close();
    await clock.flush();
    assert.equal(clock.pending(), 0);
  });

  it('远程连接交票据：票据放在请求体里，换回会话；返回不合法算协议错误', async () => {
    const session: SessionInfo = {
      id: 'sess-9',
      kind: 'device',
      deviceId: 'dev-1',
      scopes: ['thread:read'],
      guestThreadId: null,
      createdAt: 1,
      lastActiveAt: 1,
      idleExpiresAt: 2,
      revokedAt: null,
    };
    const h = harness();
    h.connection.connect();
    await h.clock.flush();
    const server = h.servers[0];
    assert.ok(server !== undefined);
    let reply: unknown = { session };
    server.onRequest((method) => {
      if (method !== SESSION_OPEN_METHOD) throw new Error(`不应该调用 ${method}`);
      return reply;
    });
    assert.deepEqual(await openSession({ request: h.connection.call }, 'ticket-1'), session);
    assert.deepEqual(h.servers[0]?.requests.at(-1)?.params, { ticket: 'ticket-1' });

    reply = { session: { id: 'sess-9' } };
    assert.equal(await codeOf(openSession({ request: h.connection.call }, 'ticket-2')), 'protocol');
    h.connection.close();
  });
});

/** 让真实的宏任务跑一轮：假服务端用 setTimeout 发第二次 hello，那不走假时钟。 */
const realTick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

const sessionOf = (id: string, scopes: string[]): SessionInfo => ({
  id,
  kind: 'device',
  deviceId: 'dev-1',
  scopes: scopes as SessionInfo['scopes'],
  guestThreadId: null,
  createdAt: 1,
  lastActiveAt: 1,
  idleExpiresAt: 2,
  revokedAt: null,
});

/**
 * 像真实的远程服务端那样握手（契约 v1 与协同板第 25 节）：
 * 连接后先发一次未鉴权的 hello；session.open 通过之后再发一次带真正作用域的 hello。
 */
type Behavior = 'ok-after' | 'ok-before' | 'reject' | 'never';

/** script 按第几次拨号给出服务端的表现；最后一次之后都沿用最后一项。 */
function remoteHarness(script: readonly Behavior[]) {
  const clock = createFakeClock();
  const links: MemoryLink[] = [];
  const servers: MemoryRpcServer[] = [];
  const failures: PortError[] = [];
  const tickets: string[] = [];
  let result: RemoteHandshakeResult | null = null;
  let dials = 0;
  const connection = createConnection({
    dial: async () => {
      dials += 1;
      const link = createMemoryLink();
      const server = createMemoryRpcServer(link.server);
      links.push(link);
      servers.push(server);
      // 第一次 hello：还没有鉴权，作用域是空的。
      server.notify('hello', goodHello({ sessionId: null, scopes: [] }));
      const behavior = script[Math.min(dials, script.length) - 1] ?? 'ok-after';
      server.onRequest((method, params) => {
        if (method !== SESSION_OPEN_METHOD) throw new Error(`握手完成之前不该调用 ${method}`);
        tickets.push(String((params as { ticket?: unknown }).ticket));
        if (behavior === 'reject') throw Object.assign(new Error('票据无效'), { code: 'invalid_ticket' });
        const upgraded = goodHello({ sessionId: 'sess-1', scopes: ['thread:read'] });
        if (behavior === 'ok-before') server.notify('hello', upgraded);
        // 「紧接着再发一次」：用真实的宏任务，保证它晚于响应到达。
        if (behavior === 'ok-after') setTimeout(() => server.notify('hello', upgraded), 0);
        // never：接受了票据、回了对，却不发第二次 hello。
        return { session: sessionOf('sess-1', ['thread:read']) };
      });
      await link.client.open();
      return link.client;
    },
    handshake: async (context) => {
      try {
        result = await remoteHandshake(
          context,
          async () => `ticket-${tickets.length + 1}`,
          { setTimer: clock.setTimer, clearTimer: clock.clearTimer },
        );
      } catch (error) {
        failures.push(error instanceof PortError ? error : new PortError('handshake', String(error)));
        throw error;
      }
    },
    backoff: createBackoff({ baseMs: 1000, capMs: 1000, random: () => 0.5 }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    autoConnect: false,
  });
  return { connection, clock, links, servers, failures, tickets, result: () => result, dials: () => dials };
}

describe('远程连接的完整握手：第一次 hello → session.open → 第二次 hello', () => {
  it('方法名就是契约里的 session.open，鉴权级别是 bootstrap', () => {
    assert.equal(SESSION_OPEN_METHOD, 'session.open');
    assert.ok(Object.hasOwn(METHOD_META, SESSION_OPEN_METHOD));
    assert.equal(METHOD_META[SESSION_OPEN_METHOD].access, 'bootstrap');
  });

  for (const order of ['after-response', 'before-response'] as const) {
    it(`以第二次 hello 为准（第二次 hello 在响应${order === 'after-response' ? '之后' : '之前'}到达）`, async () => {
      const h = remoteHarness([order === 'after-response' ? 'ok-after' : 'ok-before']);
      h.connection.connect();
      await h.clock.flush();
      await realTick();
      await h.clock.flush();
      assert.equal(h.connection.status, 'connected');
      const result = h.result();
      assert.ok(result !== null);
      assert.equal(result.hello.sessionId, 'sess-1');
      assert.deepEqual(result.hello.scopes, ['thread:read'], '作用域是交接之后那一次 hello 里的，不是第一次的空列表');
      assert.equal(result.session.id, 'sess-1');
      // 票据放在请求体里交给服务端。
      assert.deepEqual(h.servers[0]?.requests.map((request) => [request.method, request.params]), [
        [SESSION_OPEN_METHOD, { ticket: 'ticket-1' }],
      ]);
      assert.equal(h.failures.length, 0);
      // 握手结束了，只剩连接自己的东西：没有留下等 hello 的定时器。
      assert.equal(h.clock.pending(), 0);
      h.connection.close();
    });
  }

  it('票据被拒：握手失败并进入退避；连接保持未鉴权；重连时换一张新票据', async () => {
    const h = remoteHarness(['reject', 'ok-after']);
    h.connection.connect();
    await h.clock.flush();
    await realTick();
    assert.equal(h.connection.status, 'reconnecting');
    assert.equal(h.failures.length, 1);
    assert.equal(h.failures[0]?.code, 'remote');
    assert.equal(h.failures[0]?.remoteCode, 'invalid_ticket');
    assert.equal(h.result(), null);
    await h.clock.advance(500);
    await h.clock.flush();
    await realTick();
    assert.equal(h.connection.status, 'connected');
    // 第二次握手换了新票据。
    assert.deepEqual(h.tickets, ['ticket-1', 'ticket-2']);
    assert.equal(h.result()?.hello.sessionId, 'sess-1');
    h.connection.close();
    await h.clock.flush();
    assert.equal(h.clock.pending(), 0, '被拒的那一次留下的等待都收掉了');
  });

  it('服务端说交接通过了、却不发第二次 hello：到时间算握手失败，不带着未鉴权的连接往下走', async () => {
    const h = remoteHarness(['never', 'ok-after']);
    h.connection.connect();
    await h.clock.flush();
    await realTick();
    assert.equal(h.connection.status, 'connecting', '还在等第二次 hello');
    await h.clock.advance(5_000);
    assert.equal(h.connection.status, 'reconnecting');
    assert.equal(h.failures[0]?.code, 'handshake');
    assert.match(h.failures[0]?.message ?? '', /hello 超时/);
    assert.equal(h.connection.health().lastConnectedAt, null, '从来没有算作连上过');
    await h.clock.advance(500);
    await h.clock.flush();
    await realTick();
    assert.equal(h.connection.status, 'connected');
    assert.equal(h.dials(), 2);
    h.connection.close();
  });
});

describe('换票据之前的准备步骤（prepare）', () => {
  /** prepare 另外拿到这条连接的调用入口：读环境描述要用它（连接本身要等握手完成才接受调用）。 */
  function harness(prepare: (hello: ServerHello, rpc: RpcCaller) => Promise<void>) {
    const clock = createFakeClock();
    const link = createMemoryLink();
    const server = createMemoryRpcServer(link.server);
    const calls: string[] = [];
    const failures: PortError[] = [];
    let result: RemoteHandshakeResult | null = null;
    server.notify('hello', goodHello({ sessionId: null, scopes: [] }));
    server.onRequest((method) => {
      calls.push(method);
      if (method === 'env.describe') return { environmentId: 'env-1', name: '本机', version: '0.0.1', protocol: 1, now: 1 };
      setTimeout(() => server.notify('hello', goodHello({ sessionId: 'sess-1', scopes: ['thread:read'] })), 0);
      return { session: sessionOf('sess-1', ['thread:read']) };
    });
    const connection = createConnection({
      dial: async () => {
        await link.client.open();
        return link.client;
      },
      handshake: async (context) => {
        try {
          result = await remoteHandshake(context, async () => 'ticket-1', {
            prepare: (hello) => {
              calls.push(`prepare:${hello.sessionId === null ? 'unauthenticated' : 'session'}`);
              return prepare(hello, context.rpc);
            },
            setTimer: clock.setTimer,
            clearTimer: clock.clearTimer,
          });
        } catch (error) {
          failures.push(error instanceof PortError ? error : new PortError('handshake', String(error)));
          throw error;
        }
      },
      backoff: createBackoff({ baseMs: 1000, capMs: 1000, random: () => 0.5 }),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      autoConnect: false,
    });
    return { clock, connection, server, calls, failures, result: () => result };
  }

  it('prepare 在第一次 hello 之后、取票据之前执行；结果里带着第一次 hello', async () => {
    const h = harness(async (hello, rpc) => {
      assert.equal(hello.environmentId, 'env-1');
      assert.deepEqual(await rpc.request('env.describe'), { environmentId: 'env-1', name: '本机', version: '0.0.1', protocol: 1, now: 1 });
    });
    h.connection.connect();
    await h.clock.flush();
    await realTick();
    await h.clock.flush();
    assert.equal(h.connection.status, 'connected');
    assert.deepEqual(h.calls, ['prepare:unauthenticated', 'env.describe', SESSION_OPEN_METHOD]);
    const result = h.result();
    assert.ok(result !== null);
    assert.equal(result.first.sessionId, null, '第一次 hello 是未鉴权的');
    assert.deepEqual(result.first.scopes, []);
    assert.equal(result.hello.sessionId, 'sess-1');
    assert.equal(h.failures.length, 0);
    h.connection.close();
  });

  it('prepare 失败：握手失败，票据根本没取、没发；等第二次 hello 的监听也收掉了', async () => {
    const h = harness(async () => {
      throw new PortError('handshake', '对方不是预期的环境');
    });
    h.connection.connect();
    await h.clock.flush();
    await realTick();
    assert.equal(h.connection.status, 'reconnecting');
    assert.equal(h.failures.length, 1);
    assert.equal(h.failures[0]?.message, '对方不是预期的环境');
    // 只调用了 prepare，没有去换票据，更没有交票据：凭据没有发出去。
    assert.deepEqual(h.calls, ['prepare:unauthenticated']);
    assert.deepEqual(h.server.requests, []);
    assert.equal(h.result(), null);
    h.connection.close();
    await h.clock.flush();
    assert.equal(h.clock.pending(), 0);
  });
});
