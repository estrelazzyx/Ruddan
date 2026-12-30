import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connectTerminalHost, ensureTerminalHost, terminalHostPaths } from '@marina/terminal-host';
import { prepareWindowsRemoval } from '../lib/windows-terminals.mjs';

test('FR-INS-01 卸载核对真实独立宿主，保留运行中的终端和并发连接，只释放空宿主', {
  timeout: 30_000,
}, async () => {
  const data = mkdtempSync(join(tmpdir(), 'marina-terminal-remove-'));
  const paths = terminalHostPaths(data);
  let app;
  try {
    let stops = 0;
    const stop = () => { stops++; };
    await prepareWindowsRemoval(data, stop);
    assert.equal(stops, 1);
    assert.ok(!existsSync(paths.pidPath), '没有宿主时不创建进程');
    app = await ensureTerminalHost({ paths });
    const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
    const id = 'user:test';
    const child = await app.open({
      id, threadId: 'test', kind: 'user', cwd: data, env,
      command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
    });
    await assert.rejects(prepareWindowsRemoval(data, stop), /仍有终端/);
    assert.equal(stops, 1, '终端未结束时不能先停服');
    const session = (await app.list()).find(item => item.id === id);
    assert.ok(session.alive);
    assert.equal(session.pid, child.session.pid);
    await app.kill(id);
    for (let i = 0; i < 100 && (await app.list()).some(item => item.alive); i++) await delay(30);
    await assert.rejects(prepareWindowsRemoval(data, stop), /仍在使用/);
    assert.ok(existsSync(paths.pidPath), '另一窗口仍然使用宿主');
    await prepareWindowsRemoval(data, () => app.close());
    assert.ok(!existsSync(paths.pidPath));
  } finally {
    app?.close();
    const host = await connectTerminalHost({ paths }).catch(() => null);
    try { await host?.shutdown(); } finally { host?.close(); }
    rmSync(data, { recursive: true, force: true, maxRetries: 4 });
  }
});
