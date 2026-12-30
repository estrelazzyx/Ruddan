import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { describe, it } from 'node:test';
import type { WebSocket as ServerSocket } from 'ws';
import { WebSocketServer } from 'ws';
import { createBackoff } from './backoff.ts';
import { createConnection } from './connection.ts';
import { createRpcClient } from './rpc.ts';
import { PortError, type PortNotification } from './types.ts';
import { settle } from './testing.ts';
import { createWebSocketTransport } from './ws-transport.ts';

interface Frame {
  id?: number;
  method?: string;
  params?: unknown;
}

/** 起一个真实的 WebSocket 服务端（回环，随机端口）。这是服务端现在用的同一个库。 */
async function startServer(
  onMessage: (socket: ServerSocket, frame: Frame) => void,
  onConnect?: (socket: ServerSocket) => void,
): Promise<{
  port: number;
  sockets: ServerSocket[];
  close(): Promise<void>;
}> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const sockets: ServerSocket[] = [];
  wss.on('connection', (socket) => {
    sockets.push(socket);
    // 真实服务端在连接建立时立刻发 hello，不等客户端说话。
    onConnect?.(socket);
    socket.on('message', (data) => {
      onMessage(socket, JSON.parse(String(data)) as Frame);
    });
  });
  await once(wss, 'listening');
  const address = wss.address();
  return {
    port: typeof address === 'object' && address !== null ? address.port : 0,
    sockets,
    close: () =>
      new Promise<void>((resolve) => {
        // ws 的 close() 要等所有客户端都断开才回调；先把它们断掉，测试不会因为忘了关客户端而挂住。
        for (const socket of wss.clients) socket.terminate();
        wss.close(() => resolve());
      }),
  };
}

/** 轮询等到条件成立；超时就算失败。真实套接字不用假时钟。 */
async function waitFor(condition: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 找一个确定没人监听的端口：开一个再关掉。 */
function unusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

describe('经真实的 WebSocket 传输（回环）', () => {
  it('请求、响应、通知都能往返', async () => {
    const server = await startServer((socket, frame) => {
      if (typeof frame.id === 'number' && frame.method === 'echo') {
        socket.send(JSON.stringify({ id: frame.id, result: { method: frame.method, params: frame.params } }));
      }
      if (frame.method === 'hello') socket.send(JSON.stringify({ method: 'event', params: { threadId: 't', seq: 1 } }));
    });
    try {
      const transport = createWebSocketTransport(`ws://127.0.0.1:${server.port}/rpc`);
      await transport.open();
      assert.equal(transport.isOpen(), true);
      const rpc = createRpcClient({ transport });
      // 帧到 RPC 这一步平时由 createConnection 接；这里单独测传输，所以手工接上。
      transport.onFrame(rpc.handleFrame);
      const notifications: PortNotification[] = [];
      rpc.onNotification((notification) => notifications.push(notification));
      assert.deepEqual(await rpc.request('echo', { a: 1 }), { method: 'echo', params: { a: 1 } });
      rpc.notify('hello');
      await waitFor(() => notifications.length === 1, '服务端推送的通知');
      assert.deepEqual(notifications[0]?.method, 'event');
      transport.close();
    } finally {
      await server.close();
    }
  });

  it('服务端断开：收到对端关闭；连接管理层随后重新拨号并再次握手', async () => {
    let handshakes = 0;
    const server = await startServer((socket, frame) => {
      if (frame.method === 'session.auth') {
        handshakes += 1;
        socket.send(JSON.stringify({ id: frame.id, result: {} }));
      }
      if (frame.method === 'kick') socket.close(4001, '请重新登录');
    });
    const statuses: string[] = [];
    const errors: Array<string | null> = [];
    // 自动连接：构造完状态就已是 connecting；监听器只收之后的变化。
    const connection = createConnection({
      dial: async () => {
        const transport = createWebSocketTransport(`ws://127.0.0.1:${server.port}/rpc`);
        await transport.open();
        return transport;
      },
      handshake: async ({ rpc }) => {
        await rpc.request('session.auth', { ticket: 'ok' });
      },
      backoff: createBackoff({ baseMs: 20, capMs: 40, random: () => 0.5 }),
    });
    // 断言失败也要关连接，否则套接字会把测试进程一直拖着。
    connection.onStatus((status) => statuses.push(status));
    connection.onHealth((health) => errors.push(health.lastError));
    try {
      assert.equal(connection.status, 'connecting');
      await waitFor(() => connection.status === 'connected', '第一次连上');
      assert.equal(handshakes, 1);
      // 服务端收到 kick 直接断开、不回响应：这是一次读，结果明确是「没收到」。
      await assert.rejects(
        connection.call('kick'),
        (error: unknown) => error instanceof PortError && error.code === 'disconnected',
      );
      await waitFor(() => connection.status === 'connected' && handshakes === 2, '重连并再次握手');
      assert.equal(server.sockets.length, 2);
      // 重连拨号期间状态是 reconnecting，不回到 connecting。
      assert.deepEqual(statuses, ['connected', 'reconnecting', 'connected']);
      // 断开的原因记在健康里；重新连上后清掉。
      assert.ok(errors.includes('请重新登录'), `应记录断开原因，实际：${JSON.stringify(errors)}`);
      assert.equal(connection.health().lastError, null);
      assert.equal(connection.health().failures, 0);
    } finally {
      connection.close();
      await server.close();
    }
  });

  it('服务端连上就发 hello：登记处理器之前到达的帧不会丢', async () => {
    const hello = {
      method: 'hello',
      params: { protocol: 1, version: '0.0.1', environmentId: 'env-1', name: '书房的 Mac', scopes: [], sessionId: null, implemented: [] },
    };
    const server = await startServer(() => {}, (socket) => socket.send(JSON.stringify(hello)));
    try {
      const transport = createWebSocketTransport(`ws://127.0.0.1:${server.port}/rpc`);
      await transport.open();
      // 故意等一会儿再登记处理器：真实服务端在这段时间里早把 hello 发完了。
      await new Promise((resolve) => setTimeout(resolve, 150));
      const frames: string[] = [];
      transport.onFrame((frame) => frames.push(frame));
      // 攒下的帧在登记之后的下一次微任务交出。
      await settle();
      assert.equal(frames.length, 1);
      assert.deepEqual(JSON.parse(frames[0] ?? '{}'), hello);
      transport.close();
    } finally {
      await server.close();
    }
  });

  it('没人监听：open 拒绝，并说明原因', async () => {
    const port = await unusedPort();
    const transport = createWebSocketTransport(`ws://127.0.0.1:${port}/rpc`);
    await assert.rejects(transport.open(), /连不上/);
    assert.equal(transport.isOpen(), false);
    assert.throws(() => transport.send('x'), (error: unknown) => error instanceof PortError && error.code === 'offline');
  });

  it('主动关闭：不再触发关闭回调，也不再收帧', async () => {
    const server = await startServer((socket) => socket.send(JSON.stringify({ method: 'event', params: {} })));
    try {
      const transport = createWebSocketTransport(`ws://127.0.0.1:${server.port}/rpc`);
      await transport.open();
      let closes = 0;
      let frames = 0;
      transport.onClose(() => {
        closes += 1;
      });
      transport.onFrame(() => {
        frames += 1;
      });
      transport.close();
      assert.equal(transport.isOpen(), false);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(closes, 0);
      assert.equal(frames, 0);
      await waitFor(() => server.sockets[0]?.readyState === 3, '服务端看到连接关闭');
    } finally {
      await server.close();
    }
  });
});
