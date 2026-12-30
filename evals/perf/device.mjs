import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createLiveTransport } from '../../apps/web/src/lib/live-transport.ts';
import { hostTimeMs } from './clock.mjs';

export async function until(condition, label) {
  const end = performance.now() + 12000;
  while (!condition()) {
    if (performance.now() >= end) throw new Error(label + '超时');
    await delay(2);
  }
}

const marker = 'MARINA_TERMINAL_ONLY_';
const encoded = Buffer.from(marker).toString('base64');

// 与真实 Web 端共享握手、分页、内存游标、重连和去重逻辑。另存帧大小，以免把字数当成字节数。
export function device(url) {
  const frames = [];
  const received = [];
  const sync = new Map();
  const sockets = new Set();
  const live = createLiveTransport({
    url,
    socketFactory(address) {
      const socket = new WebSocket(address);
      sockets.add(socket);
      socket.addEventListener('close', () => sockets.delete(socket));
      socket.addEventListener('message', ({ data }) => {
        const frame = JSON.parse(data);
        frames.push({
          method: frame.method,
          type: frame.params?.type,
          bytes: Buffer.byteLength(data),
          rows: frame.result?.events?.length ?? 0,
          output: frame.method === 'output' ? frame.params : null,
          hasRaw: data.includes(marker) || data.includes(encoded),
        });
      });
      return socket;
    },
  });
  live.subscribe(event => {
    if (event.type === 'thread.sync') sync.set(event.threadId, event.state);
    if (event.type === 'thread.event') received.push({ event, time: hostTimeMs() });
  });
  return {
    live, frames, received, sync,
    async offline() {
      live.close();
      await until(() => sockets.size === 0, '关闭设备连接');
      assert.equal(live.connectionState, 'offline');
    },
    async ready(ids) {
      await until(() => {
        if (ids.some(id => sync.get(id) === 'failed')) throw new Error('订阅追平失败');
        return live.connectionState === 'online' && ids.every(id => sync.get(id) === 'live');
      }, '等待所有线程追平');
    },
  };
}

export function traffic(frames) {
  assert.ok(frames.length, '必须有实际下行帧');
  let bytes = 0, rows = 0, maxBytes = 0, maxRows = 0;
  for (const frame of frames) {
    bytes += frame.bytes;
    rows += frame.rows;
    maxBytes = Math.max(maxBytes, frame.bytes);
    maxRows = Math.max(maxRows, frame.rows);
  }
  return { bytes, rows, maxBytes, maxRows };
}

// 同时核对序号、归属、内容与数量。仅核对最终游标会放过中间的漏发和重发。
export function verifyDelivery(received, cursors, phase, counts) {
  const seen = new Map();
  for (const { event } of received) {
    const id = event.threadId;
    assert.ok(counts.has(id), '收到了未订阅线程的事件');
    const index = seen.get(id) ?? 0;
    assert.equal(event.seq, cursors.get(id) + index + 1, '序号中断或重复');
    assert.equal(event.payload.type, 'text.delta');
    assert.equal(event.payload.text, phase + '/' + id + '/' + index + '/同步消息');
    seen.set(id, index + 1);
  }
  for (const [id, count] of counts) {
    assert.equal(seen.get(id), count, '交付条数不符');
    cursors.set(id, cursors.get(id) + count);
  }
}
