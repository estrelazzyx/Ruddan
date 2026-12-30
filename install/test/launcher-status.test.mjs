// FR-ENV-01、03，DP-1。临时安装目录，不读取实际环境或启动登录服务。
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { layout, serverEntry } from '../lib/paths.mjs';
import { isMarinaServer, readPid, readPort } from '../lib/runtime.mjs';

const execute = promisify(execFile);

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'marina-status-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = join(root, '本机 服务');
  const dirs = layout(home, join(root, '数据'));
  const env = { HOME: root, PATH: '/usr/bin:/bin', MARINA_HOME: home, MARINA_DATA_DIR: dirs.data, TMPDIR: root };
  for (const dir of [dirs.run, dirs.nodeBin, join(dirs.current, 'apps')]) mkdirSync(dir, { recursive: true });
  symlinkSync(process.execPath, dirs.node);
  symlinkSync(join(import.meta.dirname, '../../apps/cli'), join(dirs.current, 'apps/cli'));
  const launcher = join(import.meta.dirname, '../lib/launcher.mjs');
  const call = async (...args) => (await execute(process.execPath, [launcher, ...args], { env, cwd: root, timeout: 15000 })).stdout;
  return { dirs, call };
}

test('FR-ENV-03 状态与自检各只列一次数据目录，停服时给出启动步骤', async t => {
  const { dirs, call } = setup(t);
  for (const command of ['status', 'doctor']) {
    const result = await call(command);
    assert.equal(result.split(dirs.data).length - 1, 1);
    assert.match(result, /未运行/);
    assert.match(result, /ruddan start/);
    assert.doesNotMatch(result, /ruddan stop/);
    assert.ok(result.includes(dirs.serverLog));
  }
});

test('FR-ENV-03 进程号已复用时，状态和自检不再推荐旧地址，也不改进程记录', async t => {
  const { dirs, call } = setup(t);
  writeFileSync(dirs.pidFile, String(process.pid));
  writeFileSync(dirs.portFile, '45678');
  for (const command of ['status', 'doctor']) {
    const result = await call(command);
    assert.doesNotMatch(result, /运行中|127\.0\.0\.1|ruddan stop/);
    assert.match(result, /无法确认/);
    assert.ok(result.includes(dirs.pidFile));
    assert.equal(readFileSync(dirs.pidFile, 'utf8'), String(process.pid));
  }
});

test('DP-1 停服或记录失效时，默认命令不向旧端口发请求，环境簿与显式地址仍可用', async t => {
  const { dirs, call } = setup(t);
  let calls = 0;
  const http = createServer((req, res) => {
    calls++;
    req.resume();
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  const port = String(http.address().port);
  writeFileSync(dirs.portFile, port);
  for (const reused of [false, true]) {
    if (reused) writeFileSync(dirs.pidFile, String(process.pid));
    const error = await call('env', 'status', '--json').catch(error => error);
    assert.equal(calls, 0, '旧端口没有收到请求');
    assert.equal(error.code, 1);
    const receipt = JSON.parse(error.stdout);
    assert.equal(receipt.error.code, 'not_running');
    assert.match(receipt.next[0], reused ? /ruddan status/ : /ruddan start/);
    assert.equal(JSON.parse(await call('env', 'list', '--json')).ok, true);
    assert.match(await call('help', 'env'), /^\s*list\s+列出/m);
  }
  await assert.rejects(call('env', 'status', '--url', 'http://127.0.0.1:' + port, '--json'));
  assert.equal(calls, 1);
});

test('FR-ENV-03 启动器只确认当前安装的服务进程，子目录内另一份安装不算', async t => {
  const { dirs, call } = setup(t);
  const entry = serverEntry(dirs.home);
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, "process.stdout.write('started');setInterval(() => {}, 1000);");
  const child = spawn(dirs.node, [entry], { cwd: dirs.home, stdio: ['ignore', 'pipe', 'inherit'] });
  const done = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
  });
  await once(child.stdout, 'data');
  assert.equal(isMarinaServer(child.pid, dirs.home), true);
  assert.equal(isMarinaServer(child.pid, dirname(dirs.home)), false);
  writeFileSync(dirs.pidFile, String(child.pid));
  writeFileSync(dirs.portFile, '45678x');
  const status = await call('status');
  assert.doesNotMatch(status, /运行中|127\.0\.0\.1/);
  assert.ok(status.includes(dirs.portFile));
  const failed = await call('env', 'status', '--json').catch(error => error);
  assert.equal(JSON.parse(failed.stdout).error.code, 'not_running');
});

test('FR-ENV-03 进程和端口记录损坏时不使用数字前缀', t => {
  const { dirs } = setup(t);
  for (const value of ['123.4', '123xyz', '123\n456', '1e3', '+123', '9007199254740993']) {
    writeFileSync(dirs.pidFile, value);
    assert.equal(readPid(dirs.pidFile), 0, value);
    assert.equal(readPort(dirs.pidFile), 0, value);
  }
});
