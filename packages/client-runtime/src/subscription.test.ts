import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMemoryCursorStore } from './cursor.ts';
import { createSubscriptionEngine } from './subscription.ts';
import { createHistoryServer, createScriptedPort, range, settle, threadEvent } from './testing.ts';
import { PortError } from './types.ts';

describe('断线续传：不丢不重（FR-RMT-20）', () => {
  it('断网期间服务端继续产生 100 条事件，重连后全部补齐，每条只交付一次', async () => {
    const p = createScriptedPort();
    const server = createHistoryServer(7);
    p.respond(server.respond);
    const engine = createSubscriptionEngine({ port: p.port, pageSize: 7 });
    server.add('t', 100);
    const delivered: number[] = [];
    engine.subscribe('t', (event) => delivered.push(event.seq));
    await settle();
    assert.deepEqual(delivered, range(1, 100));
    assert.equal(engine.isLive('t'), true);

    // 断网：期间服务端又产生了 100 条。
    p.setStatus('reconnecting');
    assert.equal(engine.isLive('t'), false);
    assert.equal(engine.isBehind(), true);
    server.add('t', 100);
    const before = p.calls.length;
    p.setStatus('connected');
    await settle();
    // 100 条、每页 7 条：14 页满的加 1 页 2 条的；从游标之后开始。
    assert.equal(p.calls.length - before, 15);
    assert.equal(p.calls[before], 'thread.subscribe:t:101');
    assert.deepEqual(delivered, range(1, 200));
    assert.equal(new Set(delivered).size, 200);
    assert.equal(engine.cursor('t'), 200);
    assert.equal(engine.isBehind(), false);
  });

  it('分页：hasMore 为 true 时一直翻，直到一次 hasMore 为 false 才进入实时', async () => {
    const p = createScriptedPort();
    const server = createHistoryServer(40);
    p.respond(server.respond);
    const engine = createSubscriptionEngine({ port: p.port, pageSize: 40 });
    server.add('t', 100);
    const delivered: number[] = [];
    engine.subscribe('t', (event) => delivered.push(event.seq));
    await settle();
    assert.deepEqual(p.calls, ['thread.subscribe:t:1', 'thread.subscribe:t:41', 'thread.subscribe:t:81']);
    assert.equal(engine.isLive('t'), true);
    assert.deepEqual(delivered, range(1, 100));
  });

  it('重复推送的事件被丢弃', async () => {
    const p = createScriptedPort();
    const server = createHistoryServer(10);
    p.respond(server.respond);
    const engine = createSubscriptionEngine({ port: p.port });
    server.add('t', 5);
    const delivered: number[] = [];
    engine.subscribe('t', (event) => delivered.push(event.seq));
    await settle();
    p.push(threadEvent('t', 3));
    p.push(threadEvent('t', 5));
    await settle();
    assert.deepEqual(delivered, range(1, 5));
    assert.equal(engine.cursor('t'), 5);
  });

  it('实时推送跳号时立刻补缺口，补上后按序交付', async () => {
    const p = createScriptedPort();
    const server = createHistoryServer(10);
    p.respond(server.respond);
    const engine = createSubscriptionEngine({ port: p.port });
    server.add('t', 5);
    const delivered: number[] = [];
    engine.subscribe('t', (event) => delivered.push(event.seq));
    await settle();
    // 服务端现在有 1 到 8，但实时推送先到了 8 和 7，缺 6。
    server.add('t', 3);
    p.push(threadEvent('t', 8));
    p.push(threadEvent('t', 7));
    assert.deepEqual(delivered, range(1, 5));
    await settle();
    assert.deepEqual(delivered, range(1, 8));
    assert.equal(p.calls.at(-1), 'thread.subscribe:t:6');
    assert.equal(engine.isLive('t'), true);
    assert.equal(engine.failure('t'), null);
  });

  it('补不齐的缺口：停在缺口处不跳过，记下原因', async () => {
    const p = createScriptedPort((method) =>
      method === 'thread.subscribe'
        ? { events: [threadEvent('t', 1), threadEvent('t', 2), threadEvent('t', 4)], hasMore: false }
        : {},
    );
    const engine = createSubscriptionEngine({ port: p.port });
    const delivered: number[] = [];
    engine.subscribe('t', (event) => delivered.push(event.seq));
    await settle();
    assert.deepEqual(delivered, [1, 2]);
    assert.equal(engine.isLive('t'), false);
    assert.equal(engine.failure('t'), '有事件的序号补不齐');
  });

  it('线程不存在：记下失败原因，不自动重试', async () => {
    const p = createScriptedPort((method) => {
      if (method === 'thread.subscribe') throw new PortError('remote', '线程不存在', 'not_found');
      return {};
    });
    const engine = createSubscriptionEngine({ port: p.port });
    const delivered: number[] = [];
    engine.subscribe('t', (event) => delivered.push(event.seq));
    await settle();
    assert.deepEqual(delivered, []);
    assert.equal(engine.failure('t'), '线程不存在');
    assert.equal(engine.isLive('t'), false);
    assert.equal(engine.isBehind(), true);
    assert.deepEqual(p.calls, ['thread.subscribe:t:1']);
    // 显式要求重试才会再试一次。
    engine.resync('t');
    await settle();
    assert.equal(p.calls.length, 2);
  });

  it('因为断线没补完不算线程的问题，重新连上会再补', async () => {
    const p = createScriptedPort();
    const server = createHistoryServer(10);
    p.respond(server.respond);
    server.add('t', 3);
    p.setStatus('reconnecting');
    const engine = createSubscriptionEngine({ port: p.port });
    const delivered: number[] = [];
    engine.subscribe('t', (event) => delivered.push(event.seq));
    await settle();
    assert.deepEqual(delivered, []);
    assert.equal(engine.failure('t'), null);
    p.setStatus('connected');
    await settle();
    assert.deepEqual(delivered, [1, 2, 3]);
    assert.equal(engine.isLive('t'), true);
  });

  it('取消订阅后不再交付，服务端的订阅也撤掉', async () => {
    const p = createScriptedPort();
    const server = createHistoryServer(10);
    p.respond(server.respond);
    const engine = createSubscriptionEngine({ port: p.port });
    server.add('t', 2);
    const delivered: number[] = [];
    const stop = engine.subscribe('t', (event) => delivered.push(event.seq));
    await settle();
    stop();
    assert.deepEqual(delivered, [1, 2]);
    assert.deepEqual(engine.counts(), { subscribed: 0, live: 0 });
    assert.equal(p.calls.at(-1), 'thread.unsubscribe:t:undefined');
    p.push(threadEvent('t', 3));
    await settle();
    assert.deepEqual(delivered, [1, 2]);
  });

  it('多个订阅者各自都收到一遍；一个订阅者抛错不影响别人，也不打断续传', async () => {
    const p = createScriptedPort();
    const server = createHistoryServer(10);
    p.respond(server.respond);
    const errors: unknown[] = [];
    const engine = createSubscriptionEngine({
      port: p.port,
      onError: (error) => errors.push(error),
    });
    server.add('t', 3);
    const first: number[] = [];
    const second: number[] = [];
    engine.subscribe('t', (event) => {
      first.push(event.seq);
      throw new Error(`处理 ${event.seq} 时出错`);
    });
    engine.subscribe('t', (event) => second.push(event.seq));
    await settle();
    assert.deepEqual(first, [1, 2, 3]);
    assert.deepEqual(second, [1, 2, 3]);
    assert.equal(errors.length, 3);
    assert.equal(engine.isLive('t'), true);
  });

  it('形状不对的通知被忽略', async () => {
    const p = createScriptedPort();
    const engine = createSubscriptionEngine({ port: p.port });
    const delivered: number[] = [];
    engine.subscribe('t', (event) => delivered.push(event.seq));
    await settle();
    p.push({ threadId: 't', seq: '不是数字' });
    p.push({ threadId: 't' });
    p.push(null);
    p.push({ threadId: 't', seq: 0 });
    p.push(threadEvent('t', 1), '别的方法');
    await settle();
    assert.deepEqual(delivered, []);
    p.push(threadEvent('t', 1));
    await settle();
    assert.deepEqual(delivered, [1]);
  });

  it('游标可以持久化：换一个引擎也从上次的位置继续', async () => {
    const cursors = createMemoryCursorStore();
    const p = createScriptedPort();
    const server = createHistoryServer(10);
    p.respond(server.respond);
    server.add('t', 10);
    const first = createSubscriptionEngine({ port: p.port, cursors });
    const seen: number[] = [];
    first.subscribe('t', (event) => seen.push(event.seq));
    await settle();
    assert.deepEqual(seen, range(1, 10));
    first.dispose();

    // 页面重开：新的引擎带着同一份游标，只从 11 开始要。
    server.add('t', 2);
    const second = createSubscriptionEngine({ port: p.port, cursors });
    const after: number[] = [];
    second.subscribe('t', (event) => after.push(event.seq));
    await settle();
    assert.equal(p.calls.at(-1), 'thread.subscribe:t:11');
    assert.deepEqual(after, [11, 12]);
  });
});

it('FR-RMT-16 旧连接晚到的历史不能把新连接标成已追平，缺口可以手动补齐', async () => {
  let release!: (value: unknown) => void;
  const p = createScriptedPort(() => new Promise(resolve => { release = resolve; }));
  const states: string[] = [];
  const engine = createSubscriptionEngine({ port: p.port, onSync: (_, state) => states.push(state) });
  const seen: number[] = [];
  engine.subscribe('t', e => seen.push(e.seq));
  p.setStatus('reconnecting');
  p.respond(() => ({ events: [threadEvent('t', 2)], hasMore: false }));
  p.setStatus('connected');
  release({ events: [threadEvent('t', 1)], hasMore: false });
  await settle();
  assert.deepEqual(states, ['syncing', 'offline', 'syncing', 'failed']);
  assert.deepEqual(seen, []);
  assert.equal(engine.isLive('t'), false);
  p.respond(() => ({ events: [threadEvent('t', 1), threadEvent('t', 2)], hasMore: false }));
  engine.resync('t');
  await settle();
  assert.deepEqual(states.slice(-2), ['syncing', 'live']);
  assert.deepEqual(seen, [1, 2]);
  engine.dispose();
});
