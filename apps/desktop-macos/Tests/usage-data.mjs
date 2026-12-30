// macOS 隐藏 WebKit 加载生产设置界面，仅替换系统文件面板，使用隔离目录与回环服务。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { createApp } from '../../server/src/app.ts';
import { temporary } from '../../../evals/perf/host.mjs';

const { values } = parseArgs({ options: { dist: { type: 'string' } } });
const root = resolve(import.meta.dirname, '../../..');
const run = promisify(execFile);
await temporary(async directory => {
  const home = join(directory, 'home'), tmp = join(directory, 'tmp');
  mkdirSync(home);
  mkdirSync(tmp);
  const exe = join(directory, 'settings');
  const sdk = (await run('xcrun', ['--show-sdk-path'])).stdout.trim();
  await run('swiftc', ['-swift-version', '5', '-warnings-as-errors', '-j', '1', '-target', process.arch === 'arm64' ?
    'arm64-apple-macos12.0' : 'x86_64-apple-macos12.0', '-sdk', sdk, '-framework', 'AppKit', '-framework', 'WebKit',
    'apps/desktop-macos/Sources/DesktopNotice.swift', 'apps/desktop-macos/Sources/WebContentController.swift',
    join(import.meta.dirname, 'UsageData.swift'), '-o', exe], { cwd: root });
  const app = createApp({ dataDir: join(directory, 'db'), version: '0.2.3', staticDir: resolve(values.dist ?? join(root, 'apps/web/dist')), knownBinaries: [], adapters: new Map() });
  try {
    const { url } = await app.listen(0);
    const result = await run(exe, [url + '/#/settings', tmp], { timeout: 60000,
      env: { HOME: home, CFFIXED_USER_HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
    process.stdout.write(result.stdout);
    assert.deepEqual(app.ctx.telemetry.snapshot(), { schemaVersion: 1 });
    console.log('通过  主机撤销后未保留采集项');
  } finally { await app.close(); }
});
