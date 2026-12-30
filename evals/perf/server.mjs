import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { deliveryMs } from './clock.mjs';
import { device, traffic, until, verifyDelivery } from './device.mjs';
import { coldStart, temporary, withFixture } from './host.mjs';
import { percentile } from './metrics.mjs';

const DEVICES = 3, THREADS = 10, MEMORY_THREADS = 120;
const LIVE = 8, OFFLINE = 32, HEAVY = 513;
const HISTORY = 200;

async function createThreads(live, cwd, count) {
  const durations = [], ids = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    const { thread } = await live.call('thread.create', {
      driverId: 'fake', command: [process.execPath], cwd, commandId: 'create-' + i,
    });
    durations.push(performance.now() - start);
    assert.equal(thread.status, 'idle');
    assert.equal(thread.mode, 'supervised');
    ids.push(thread.id);
  }
  assert.equal(new Set(ids).size, count);
  return { ids, durations };
}

async function openThread({ live, frames, ready }, id, cursors, history) {
  const start = frames.length;
  const { thread } = await live.call('thread.get', { threadId: id });
  const { lastSeq } = thread;
  cursors.set(id, lastSeq);
  live.watchThread(id, lastSeq);
  if (!history) return;
  const read = async end => {
    const fromSeq = end + 1 - HISTORY;
    const page = await live.call('thread.history', { threadId: id, fromSeq, limit: HISTORY });
    assert.equal(page.hasMore, end < lastSeq);
    assert.equal(page.events.length, HISTORY);
    page.events.forEach((row, i) => {
      assert.equal(row.seq, fromSeq + i);
      assert.equal(row.threadId, id);
      assert.equal(row.payload.type, 'text.delta');
    });
  };
  await read(lastSeq);
  // 订阅响应也属于冷开销，即使它的事件数为零。
  await ready([id]);
  const cold = traffic(frames.slice(start));
  assert.equal(cold.rows, HISTORY);
  const next = frames.length;
  await read(lastSeq - HISTORY);
  const older = traffic(frames.slice(next));
  assert.equal(older.rows, HISTORY);
  return { cold, older };
}

async function checkOutput(request, devices, id, cursor) {
  const { live, frames } = devices[0];
  const counts = devices.map(d => d.frames.length);
  const { before, after, bytes } = await request({ action: 'output', ids: [id] });
  assert.equal(after, before, '原始输出污染了编排事件表');
  await until(() => frames.some(f => f.output), '独立输出通道');
  const { thread } = await live.call('thread.get', { threadId: id });
  assert.equal(thread.lastSeq, cursor);
  const page = await live.call('thread.history', { threadId: id, fromSeq: cursor + 1 });
  assert.deepEqual(page.events, []);
  await Promise.all(devices.map(d => d.live.call('env.status', {})));
  devices.forEach((d, i) => {
    const slice = d.frames.slice(counts[i]);
    assert.ok(slice.every(f => f.output || !f.hasRaw), '原始输出进入了其他通道');
    const outputs = slice.filter(f => f.output);
    assert.equal(outputs.length, i === 0 ? 1 : 0, '只有订阅该线程的设备能收到原始字节');
    if (i === 0) {
      const data = Buffer.from(outputs[0].output.dataBase64, 'base64');
      assert.equal(data.length, bytes);
      assert.ok(data.equals(Buffer.from('MARINA_TERMINAL_ONLY_'.repeat(3072))));
    }
  });
  return bytes;
}

async function idlePeak(devices) {
  let peak = 0;
  for (let i = 0; i < 2; i++) {
    const offsets = devices.map(d => d.frames.length);
    await delay(1000);
    for (const [index, d] of devices.entries()) {
      peak = Math.max(peak, d.frames.slice(offsets[index]).filter(f => f.method === 'event').length);
    }
  }
  return peak;
}

async function scenario({ request, directory, url }) {
  const devices = Array.from({ length: DEVICES }, () => device(url));
  const admin = devices[0].live;
  try {
    const rss0 = await request({ action: 'rss' });
    await Promise.all(devices.map(d => d.live.call('env.status', {})));
    const before = await request({ action: 'rss' });
    const { ids: all, durations } = await createThreads(admin, directory, MEMORY_THREADS);
    const after = await request({ action: 'rss' });
    const ids = all.slice(0, DEVICES * THREADS);
    const groups = devices.map((_, i) => ids.slice(i * THREADS, (i + 1) * THREADS));
    const long = groups.map(group => group[0]);
    const short = groups.flatMap(group => group.slice(1));
    const cursors = new Map();
    // 先填充分页历史，末页和前一页均能读取完整的 200 条。
    await request({ action: 'publish', ids: long, count: HISTORY * 2 + 5, phase: 'seed' });
    // 各连接分别等到前面排队的初始化通知到齐，再开始计算点击线程产生的流量。
    await Promise.all(devices.map(d => d.live.call('env.status', {})));
    const openings = await Promise.all(devices.map(async (d, i) => {
      const costs = await openThread(d, groups[i][0], cursors, true);
      await Promise.all(groups[i].slice(1).map(id => openThread(d, id, cursors, false)));
      await d.ready(groups[i]);
      return costs;
    }));
    const idleEvents = await idlePeak(devices);
    const rawBytes = await checkOutput(request, devices, ids[0], cursors.get(ids[0]));
    const t0 = performance.now();
    const sent = await request({ action: 'publish', ids, count: LIVE, phase: 'live' });
    assert.equal(sent.length, ids.length * LIVE, '每条实时增量都需要发送时间');
    await until(() => devices.every(d => d.received.length >= THREADS * LIVE), '实时交付');
    const elapsed = performance.now() - t0;
    const latencies = [];
    for (const [i, d] of devices.entries()) {
      verifyDelivery(d.received, cursors, 'live', new Map(groups[i].map(id => [id, LIVE])));
      d.received.forEach(({ time, event }) => {
        const round = Number(event.payload.text.split('/')[2]);
        latencies.push(deliveryMs(sent[round * ids.length + ids.indexOf(event.threadId)], time));
      });
    }
    assert.equal(latencies.length, sent.length, '实时增量计时样本缺失');
    await Promise.all(devices.map(d => d.offline()));
    devices.forEach(d => {
      assert.equal(d.received.length, THREADS * LIVE);
      d.received.length = 0;
      d.frames.length = 0;
      assert.ok([...d.sync.values()].every(state => state === 'offline'));
    });
    await request({ action: 'publish', ids: short, count: OFFLINE, phase: 'offline' });
    await request({ action: 'publish', ids: long, count: HEAVY, phase: 'offline' });
    const resume = performance.now();
    devices.forEach(d => d.live.connect());
    await Promise.all(devices.map((d, i) => d.ready(groups[i])));
    const recoverMs = performance.now() - resume;
    const costs = devices.map((d, i) => {
      verifyDelivery(d.received, cursors, 'offline',
        new Map(groups[i].map((id, index) => [id, index === 0 ? HEAVY : OFFLINE])));
      const totals = traffic(d.frames);
      assert.equal(totals.rows, d.received.length, '线上恢复条数不符，客户端可能去重后掩盖了重传');
      assert.ok(d.frames.filter(f => f.rows > 0).length > THREADS, '重放没有实际翻页');
      assert.ok(d.frames.every(f => !f.hasRaw), '追平时带回了终端字节');
      d.received.length = 0;
      return totals;
    });
    // 最后一页之后还要能收到新事件，不能只凭“已经追平”的状态通过。
    await request({ action: 'publish', ids, count: 1, phase: 'tail' });
    await Promise.all(devices.map(d => d.live.call('env.status', {})));
    devices.forEach((d, i) => verifyDelivery(d.received, cursors, 'tail', new Map(groups[i].map(id => [id, 1]))));
    return {
      metrics: {
        createMs: Math.max(...durations), idleMB: rss0 / 1e6, threadMB: Math.max(0, after - before) / MEMORY_THREADS / 1e6,
        idleEvents, liveMs: percentile(latencies), eventsPerSecond: sent.length * 1000 / elapsed, recoverMs,
        coldBytes: Math.max(...openings.map(c => c.cold.bytes)), coldRows: Math.max(...openings.map(c => c.cold.rows)),
        historyBytes: Math.max(...openings.map(c => c.older.bytes)), historyRows: Math.max(...openings.map(c => c.older.rows)),
        replayBytes: Math.max(...costs.map(c => c.maxBytes)), replayRows: Math.max(...costs.map(c => c.maxRows)),
        deviceBytes: Math.max(...costs.map(c => c.bytes)), deviceRows: Math.max(...costs.map(c => c.rows)),
      },
      samples: {
        devices: DEVICES, threadsEach: THREADS, createCount: MEMORY_THREADS, createP95Ms: percentile(durations),
        rssBefore: before, rssAfter: after, live: sent.length, replayed: costs.reduce((n, c) => n + c.rows, 0),
        afterReplay: ids.length, rawBytes, openings, recovery: costs,
      },
    };
  } finally {
    devices.forEach(d => d.live.dispose());
  }
}

export async function serverSuite() {
  const starts = [];
  for (let i = 0; i < 3; i++) starts.push(await temporary(coldStart));
  const report = await temporary(dir => withFixture(dir, scenario));
  report.metrics.startupMs = Math.max(...starts);
  report.samples.startups = starts;
  return report;
}
