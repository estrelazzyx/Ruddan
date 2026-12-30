import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { hasWindowsOwner, holdWindowsOwner, stopWindowsOwner } from '../lib/windows-host.mjs';
import { serverPath } from '../lib/runtime.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'marina 本机服务-'));
  mkdirSync(join(home, 'run'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  return home;
}

test('FR-INS-02 Windows 搜索路径保留盘符和包含空格的路径', () => {
  const paths = 'C:\\Windows;D:\\开发 工具';
  const node = 'C:\\Ruddan\\node';
  assert.equal(serverPath(paths, node, ';'), paths + ';' + node);
  assert.equal(serverPath(paths + ';' + node, node, ';'), paths + ';' + node);
});

test('FR-ENV-03 同一个进程号在另一个安装或已退出的旧版本中无效，重复停止只消费一次', async t => {
  const dir = fixture(t);
  const other = fixture(t);
  const version = join(dir, 'version 1');
  let called = 0;
  const close = holdWindowsOwner(dir, version, () => { called++; });
  try {
    assert.ok(hasWindowsOwner(dir, process.pid, version));
    assert.ok(!hasWindowsOwner(dir, process.pid, version + '-other'));
    assert.ok(!hasWindowsOwner(other, process.pid));
    assert.throws(() => stopWindowsOwner(other, process.pid), /已经退出/);
    assert.throws(() => holdWindowsOwner(dir, version, () => {}), /locked/);
    stopWindowsOwner(dir, process.pid);
    stopWindowsOwner(dir, process.pid);
    for (let i = 0; i < 80 && called === 0; i++) await delay(50);
    assert.equal(called, 1);
  } finally {
    close();
  }
  assert.ok(!hasWindowsOwner(dir, process.pid));
  assert.throws(() => stopWindowsOwner(dir, process.pid), /已经退出/);
});

test('FR-ENV-03 Windows 停服入口在当前系统实际启动服务，关闭后释放实例记录', { timeout: 30000 }, async t => {
  const home = fixture(t);
  const env = { HOME: home, MARINA_HOME: home, MARINA_DATA_DIR: join(home, 'data'), MARINA_PORT: '0', PATH: '' };
  if (process.platform === 'win32') Object.assign(env, { TEMP: home, SystemRoot: process.env.SystemRoot, USERPROFILE: home });
  const child = spawn(process.execPath, [join(import.meta.dirname, '../lib/windows-server.mjs')], {
    env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let out = '';
  child.stdout.on('data', data => { out += data; });
  child.stderr.on('data', data => { out += data; });
  try {
    for (let i = 0; i < 300 && !out.includes('RPC ') && child.exitCode === null; i++) await delay(50);
    assert.match(out, /RPC +http:\/\/127\.0\.0\.1:\d+/, out);
    assert.ok(hasWindowsOwner(home, child.pid));
    stopWindowsOwner(home, child.pid);
    for (let i = 0; i < 100 && child.exitCode === null; i++) await delay(50);
    assert.equal(child.exitCode, 0, out);
    assert.ok(!hasWindowsOwner(home, child.pid));
  } finally {
    if (child.exitCode === null) child.kill();
    await exited;
  }
});
