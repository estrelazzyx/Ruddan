import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createBackoff } from './backoff.ts';
import { createConnection } from './connection.ts';
import { createDomainState } from './domain.ts';
import { createFakeClock, type FakeClock } from './fake-clock.ts';
import { createMemoryLink, createMemoryRpcServer, type MemoryLink } from './memory-transport.ts';
import { range, threadEvent } from './testing.ts';
import type { ThreadEventLike } from './types.ts';

interface World {
  clock: FakeClock;
  links: MemoryLink[];
  connection: ReturnType<typeof createConnection>;
  /** 服务端保存的全部事件，跨重连只有一份。 */
  events: ThreadEventLike[];
  /** 服务端收到的全部调用，跨重连累计。 */
  calls: string[];
  addEvents(count: number): void;
}

/**
 * 一个跨重连保持状态的服务端：每次拨号建立一条新链路，但事件历史与调用记录只有一份。
 * 握手要带票据；订阅每页 40 条。
 */
function createWorld(options: { holdWrites?: boolean; offline?: () => boolean } = {}): World {
  const clock = createFakeClock();
  const links: MemoryLink[] = [];
  const events: ThreadEventLike[] = [];
  const calls: string[] = [];
  const connection = createConnection({
    dial: async () => {
      if (options.offline?.()) throw new Error('网络不可用');
      const link = createMemoryLink();
      links.push(link);
      const server = createMemoryRpcServer(link.server);
      server.onRequest((method, params) => {
        calls.push(method);
        const p = (params ?? {}) as Record<string, unknown>;
        if (method === 'session.auth') {
          if (p['ticket'] !== 'ok') throw Object.assign(new Error('票据无效'), { code: 'unauthorized' });
          return { sessionId: 'session-1' };
        }
        if (method === 'thread.send' && options.holdWrites === true) return new Promise<never>(() => {});
        if (method === 'thread.subscribe') {
          const from = Number(p['fromSeq'] ?? 1);
          const remaining = events.filter((event) => event.seq >= from);
          return { events: remaining.slice(0, 40), hasMore: remaining.length > 40 };
        }
        if (method === 'thread.list') return { threads: [{ id: 't', updatedAt: events.length, lastSeq: events.length }] };
        if (method === 'inbox.list') return { items: [] };
        return {};
      });
      await link.client.open();
      return link.client;
    },
    handshake: async ({ rpc }) => {
      await rpc.request('session.auth', { ticket: 'ok' });
    },
    backoff: createBackoff({ baseMs: 500, capMs: 1000, random: () => 0.5 }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    rpc: { timeoutMs: 0 },
  });
  return {
    clock,
    links,
    connection,
    events,
    calls,
    addEvents(count) {
      const start = events.length;
      for (let i = 1; i <= count; i += 1) events.push(threadEvent('t', start + i));
    },
  };
}

function linkAt(world: World, index: number): MemoryLink {
  const link = world.links[index];
  if (link === undefined) throw new Error(`第 ${index + 1} 条连接还没有建立`);
  return link;
}

function domainOf(world: World): ReturnType<typeof createDomainState> {
  return createDomainState({
    port: world.connection,
    pageSize: 40,
    now: world.clock.now,
    setTimer: world.clock.setTimer,
    clearTimer: world.clock.clearTimer,
  });
}

describe('全链路：连接、握手、断线续传、领域状态', () => {
  it('手机断网 10 分钟，重新连上后补齐期间的全部事件，不丢不重（FR-RMT-20）', async () => {
    let offline = false;
    const world = createWorld({ offline: () => offline });
    world.addEvents(10);
    const domain = domainOf(world);
    const delivered: number[] = [];
    world.connection.connect();
    await world.clock.flush();
    assert.equal(world.connection.status, 'connected');
    domain.subscribe('t', (event) => delivered.push(event.seq));
    await world.clock.flush();
    assert.deepEqual(delivered, range(1, 10));
    assert.equal(domain.engine.isBehind(), false);

    // 断网：主机继续工作，又产生了 100 条事件。
    offline = true;
    linkAt(world, 0).disconnect('client');
    await world.clock.flush();
    assert.equal(world.connection.status, 'reconnecting');
    assert.equal(domain.engine.isBehind(), true);
    world.addEvents(100);

    await world.clock.advance(10 * 60_000);
    assert.equal(world.connection.status, 'reconnecting');
    assert.deepEqual(delivered, range(1, 10));
    assert.equal(world.links.length, 1);
    offline = false;
    world.connection.connectNow();
    await world.clock.flush();
    assert.equal(world.connection.status, 'connected');
    assert.equal(world.links.length, 2);
    assert.deepEqual(delivered, range(1, 110));
    assert.equal(new Set(delivered).size, 110);
    assert.equal(domain.engine.isBehind(), false);
    assert.equal(domain.threads()[0]?.lastSeq, 110);
    assert.equal(world.calls.filter((method) => method === 'session.auth').length, 2);
  });

  it('握手带上票据才算连上；握手失败的那条连接被关掉，也不会报告 connected', async () => {
    const clock = createFakeClock();
    const links: MemoryLink[] = [];
    const statuses: string[] = [];
    let accepted = false;
    const connection = createConnection({
      dial: async () => {
        const link = createMemoryLink();
        links.push(link);
        const server = createMemoryRpcServer(link.server);
        server.onRequest((method) => {
          if (method === 'session.auth' && !accepted) throw Object.assign(new Error('票据无效'), { code: 'unauthorized' });
          return {};
        });
        await link.client.open();
        return link.client;
      },
      handshake: async ({ rpc }) => {
        await rpc.request('session.auth', { ticket: 'ok' });
      },
      backoff: createBackoff({ baseMs: 1000, capMs: 1000, random: () => 0.5 }),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      rpc: { timeoutMs: 0 },
    });
    connection.onStatus((status) => statuses.push(status));
    connection.connect();
    await clock.flush();
    assert.equal(connection.status, 'reconnecting');
    assert.equal(statuses.includes('connected'), false);
    assert.equal(links[0]?.client.isOpen(), false);
    assert.equal(connection.health().lastError, '票据无效');

    accepted = true;
    await clock.advance(500);
    assert.equal(connection.status, 'connected');
    assert.equal(links.length, 2);
    assert.equal(links[1]?.client.isOpen(), true);
  });

  it('断线时写操作结果未知，重连后不会自动重发（FR-RMT-16）', async () => {
    const world = createWorld({ holdWrites: true });
    world.connection.connect();
    await world.clock.flush();
    const outcome = world.connection.call('thread.send', { text: 'hi' }, 'write').then(
      () => '成功',
      (error: { code?: string }) => error.code ?? String(error),
    );
    await world.clock.flush();
    linkAt(world, 0).disconnect('server');
    assert.equal(await outcome, 'outcome_unknown');
    await world.clock.flush();
    await world.clock.advance(250);
    assert.equal(world.connection.status, 'connected');
    assert.equal(world.links.length, 2);
    assert.equal(world.calls.filter((method) => method === 'thread.send').length, 1);
  });
});
