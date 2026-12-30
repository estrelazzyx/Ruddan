// 真实服务端与模拟提供方放在独立进程，客户端的帧缓冲和测量开销不计入服务端 RSS。
import { createApp } from '../../apps/server/src/app.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { hostTimeMs } from './clock.mjs';

const app = createApp({
  dataDir: process.argv[2],
  adapters: new Map([['fake', new FakeAdapter()]]),
  knownBinaries: [],
});
const { url } = await app.listen(0);

function handle({ action, ids, count, phase }) {
  if (action === 'rss') {
    global.gc();
    return process.memoryUsage.rss();
  }
  if (action === 'output') {
    const id = ids[0];
    const before = app.orchestrator.store.revision;
    const bytes = Buffer.from('MARINA_TERMINAL_ONLY_'.repeat(3072));
    app.orchestrator.recordProviderEvent(id, { type: 'output', data: bytes });
    return { before, after: app.orchestrator.store.revision, bytes: bytes.length };
  }
  if (action !== 'publish') throw new Error('未定义的负载');
  const timestamps = [];
  // 轮询所有线程。每一轮携带唯一内容，便于区分重传、乱序、串台与漏发。
  for (let i = 0; i < count; i++) {
    for (const id of ids) {
      if (phase === 'live') timestamps.push(hostTimeMs());
      app.orchestrator.recordProviderEvent(id, { type: 'text.delta', text: phase + '/' + id + '/' + i + '/同步消息' });
    }
  }
  return timestamps;
}

process.on('message', request => {
  try {
    process.send({ result: handle(request) });
  } catch (error) {
    process.send({ error: error.message });
  }
});
process.once('disconnect', async () => { await app.close(); });
process.send({ result: url });
