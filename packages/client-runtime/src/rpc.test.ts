import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFakeClock } from './fake-clock.ts';
import { createMemoryLink, createMemoryRpcServer } from './memory-transport.ts';
import { createRpcClient as createClient, type RpcClientOptions } from './rpc.ts';

// RpcClient 的帧入口由连接层接线；这些单元测试直接模拟这层接线。
function createRpcClient(options: RpcClientOptions) {
  const client = createClient(options);
  options.transport.onFrame(client.handleFrame);
  return client;
}
import { PortError, type PortNotification } from './types.ts';

function setup(clock = createFakeClock()) {
  const link = createMemoryLink();
  const server = createMemoryRpcServer(link.server);
  return { clock, link, server, timers: { setTimer: clock.setTimer, clearTimer: clock.clearTimer } };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return '成功';
  } catch (error) {
    return error instanceof PortError ? error.code : String(error);
  }
}

describe('一条连接上的 RPC 客户端', () => {
  it('请求与响应按 id 关联；通知分发给订阅者', async () => {
    const { clock, link, server, timers } = setup();
    server.onRequest((method, params) => ({ method, params }));
    await link.client.open();
    const rpc = createRpcClient({ transport: link.client, timeoutMs: 0, ...timers });
    const notifications: PortNotification[] = [];
    rpc.onNotification((notification) => notifications.push(notification));

    // 两个请求并发发出，仍然各归各位。
    const first = rpc.request('echo', { a: 1 });
    const second = rpc.request('echo', { a: 2 });
    await clock.flush();
    assert.deepEqual(server.requests, [
      { id: 1, method: 'echo', params: { a: 1 } },
      { id: 2, method: 'echo', params: { a: 2 } },
    ]);
    server.notify('event', { threadId: 't', seq: 1 });
    assert.deepEqual(await first, { method: 'echo', params: { a: 1 } });
    assert.deepEqual(await second, { method: 'echo', params: { a: 2 } });
    assert.deepEqual(notifications, [{ method: 'event', params: { threadId: 't', seq: 1 } }]);
  });

  it('服务端的错误码原样带回', async () => {
    const { link, server, timers } = setup();
    server.onRequest(() => {
      throw Object.assign(new Error('线程不存在'), { code: 'not_found' });
    });
    await link.client.open();
    const rpc = createRpcClient({ transport: link.client, timeoutMs: 0, ...timers });
    await assert.rejects(rpc.request('thread.history', { threadId: 'x' }), (error: unknown) => {
      return error instanceof PortError && error.code === 'remote' && error.remoteCode === 'not_found' && error.message === '线程不存在';
    });
  });

  it('传输没打开：写调用立刻以 offline 失败，什么都没发出去', async () => {
    const { link, server, timers } = setup();
    const rpc = createRpcClient({ transport: link.client, timeoutMs: 0, ...timers });
    assert.equal(await codeOf(rpc.request('thread.send', { text: 'hi' }, 'write')), 'offline');
    rpc.notify('x');
    assert.equal(server.requests.length, 0);
  });

  it('超时：到时间以 timeout 失败；之后才到的响应被忽略', async () => {
    const clock = createFakeClock();
    const { link, server } = setup(clock);
    const delayed: { run?: () => void } = {};
    server.onRequest(
      () =>
        new Promise((resolve) => {
          delayed.run = () => resolve({ 太迟: true });
        }),
    );
    await link.client.open();
    const rpc = createRpcClient({ transport: link.client, timeoutMs: 5000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    const pending = rpc.request('slow');
    await clock.flush();
    assert.equal(clock.pending(), 1);
    await clock.advance(5000);
    assert.equal(await codeOf(pending), 'timeout');
    assert.equal(clock.pending(), 0);
    if (delayed.run === undefined) throw new Error('请求应当已经到达服务端');
    delayed.run();
    await clock.flush();
  });

  it('断开：未完成的写调用以 outcome_unknown 失败，读调用以 disconnected 失败；不会重发', async () => {
    const { clock, link, server, timers } = setup();
    server.onRequest(() => new Promise(() => {}));
    await link.client.open();
    const rpc = createRpcClient({ transport: link.client, timeoutMs: 0, ...timers });
    const write = rpc.request('thread.send', { text: 'hi' }, 'write');
    const read = rpc.request('thread.list');
    await clock.flush();
    link.disconnect('server');
    rpc.settle();
    assert.equal(await codeOf(write), 'outcome_unknown');
    assert.equal(await codeOf(read), 'disconnected');
    await clock.flush();
    assert.equal(server.requests.length, 2);
  });

  it('不是 JSON、不是对象的帧被忽略，合法的通知照常送达', async () => {
    const { clock, link, timers } = setup();
    await link.client.open();
    await link.server.open();
    const rpc = createRpcClient({ transport: link.client, timeoutMs: 0, ...timers });
    rpc.handleFrame('不是 JSON');
    rpc.handleFrame('42');
    rpc.handleFrame('null');
    rpc.handleFrame('[]');
    const seen: string[] = [];
    const stop = rpc.onNotification((notification) => seen.push(notification.method));
    link.server.send('{"method":"event","params":{"threadId":"t","seq":1}}');
    await clock.flush();
    stop();
    assert.deepEqual(seen, ['event']);
  });

  it('内存链路：可以丢帧、可以断开，两侧都会收到关闭', async () => {
    let clientClosed = false;
    let serverClosedByPeer = false;
    const link = createMemoryLink({ drop: (frame) => frame === '这一帧会丢' });
    await link.client.open();
    await link.server.open();
    link.client.onClose(() => {
      clientClosed = true;
    });
    link.server.onClose((reason) => {
      serverClosedByPeer = reason.remote;
    });
    let received = 0;
    link.server.onFrame(() => {
      received += 1;
    });
    link.client.send('这一帧会丢');
    link.client.send('这一帧不会丢');
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(received, 1);
    assert.equal(link.client.isOpen(), true);
    link.disconnect('client');
    assert.equal(link.isConnected(), false);
    assert.equal(clientClosed, true);
    assert.equal(serverClosedByPeer, true);
    assert.equal(link.client.isOpen(), false);
    assert.throws(() => link.client.send('x'), (error: unknown) => error instanceof PortError && error.code === 'offline');
  });
});
