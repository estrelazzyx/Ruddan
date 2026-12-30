// 每条用例独占一份 Web 构建、浏览器配置、数据库和随机回环端口。
import { cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../../apps/server/src/app.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { createLiveTransport } from '../../apps/web/src/lib/live-transport.ts';
import { temporary } from '../../evals/perf/host.mjs';
import { chrome } from './chrome.mjs';

export async function withMobileHost({ dist, origins = [], nativePty = false, extraAdapters = [] }, check) {
  const source = dist ?? join(import.meta.dirname, '../../apps/web/dist');
  if (!existsSync(join(source, 'index.html'))) throw new Error('请先运行 npm run build:web');
  return temporary(async directory => {
    const staticDir = join(directory, 'web');
    cpSync(source, staticDir, { recursive: true });
    const fake = nativePty ? null : new FakeAdapter();
    const app = createApp({
      dataDir: join(directory, 'db'), staticDir, knownBinaries: [], idleReclaim: false,
      remoteBind: '127.0.0.1', remotePort: 0, remoteOrigins: origins,
      ...(fake ? { adapters: new Map([['fake', fake], ...extraAdapters]) } : {}),
    });
    let admin, browser;
    try {
      const local = await app.listen(0);
      const { port } = await app.remote.listen();
      admin = createLiveTransport({ url: local.url.replace('http:', 'ws:') + '/rpc' });
      browser = chrome(directory);
      return await check({ admin, app, fake, directory, browser, local, port });
    } finally {
      admin?.dispose();
      await Promise.all([browser?.close(), app.close()]);
    }
  });
}
