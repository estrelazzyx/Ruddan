// FR-INS-01、FR-INS-02、FR-INS-09。只使用本次测试的程序、用户目录和进程。
// 在 Unix 上指定 MARINA_ACCEPT_BINARY 可以复测相同流程，不等价于 Windows 实机验收。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { connectTerminalHost, terminalHostPaths } from '@marina/terminal-host';
import { createLiveTransport } from '../../../apps/web/src/lib/live-transport.ts';
import { until } from '../../../tests/e2e/chrome.mjs';
import { pickFreePort } from '../../lib/runtime.mjs';
import { checkLocalWeb, checkRestore } from '../single/checks.mjs';

const windows = process.platform === 'win32';
const run = promisify(execFile);
const read = path => readFileSync(path, 'utf8').trim();

function fixture(root, binary) {
  const home = join(root, '服务 & 文件');
  const profile = join(root, 'profile');
  mkdirSync(profile, { mode: 0o700 });
  const tools = join(root, 'tools');
  mkdirSync(tools, { mode: 0o700 });
  const env = {
    MARINA_HOME: home, MARINA_DATA_DIR: join(root, '保存数据'),
    HOME: profile, USERPROFILE: profile, PATH: tools, TMPDIR: root, TEMP: root, TMP: root,
  };
  if (windows) {
    const system = process.env.SystemRoot;
    assert.ok(system);
    Object.assign(env, { SystemRoot: system, WINDIR: system, ComSpec: join(system, 'System32', 'cmd.exe') });
  } else {
    env.PATH = '/usr/bin:/bin';
    env.LANG = 'en_US.UTF-8';
    env.SHELL = '/bin/sh';
  }
  const call = async (...args) => (await run(binary, args, { cwd: root, env, timeout: 45000, windowsHide: true })).stdout;
  const url = () => 'http://127.0.0.1:' + read(join(home, 'run/server.port'));
  return { home, root, env, call, url };
}

async function exerciseShell(f, environmentId) {
  const connect = () => createLiveTransport({ url: f.url().replace('http:', 'ws:') + '/rpc' });
  let web = connect();
  try {
    assert.equal((await web.call('env.status', {})).environmentId, environmentId);
    const command = windows ? [f.env.ComSpec, '/d'] : ['/bin/sh'];
    const { thread } = await web.call('thread.create', {
      title: '本地安装检查', cwd: f.root, driverId: 'pty', mode: 'supervised', command,
    });
    const threadId = thread.id;
    const terminals = () => web.call('terminal.list', { threadId });
    const agent = data => web.call('terminal.input', { threadId, data, session: 'agent' });
    await web.call('thread.send', { threadId, clientMessageId: 'start', text: '', startOnly: true });
    await until(async () => (await terminals()).agent?.record.pid, '智能体终端启动', 20000);
    const { terminal } = await web.call('terminal.createUser', { threadId });
    const user = data => web.call('terminal.write', { terminalId: terminal.id, data });
    const first = await terminals();
    const value = windows ? '%MARINA_TTY_TEST%' : '$MARINA_TTY_TEST';
    const save = kind => (windows ? 'set ' : '') + 'MARINA_TTY_TEST=' + kind + '\r';
    async function verify(stage) {
      const reply = name => 'echo ' + value + ' > ' + stage + '-' + name + '.txt\r';
      await agent(reply('agent'));
      await user(reply('user'));
      await until(() => ['user', 'agent'].every(name => {
        const file = join(f.root, stage + '-' + name + '.txt');
        return existsSync(file) && read(file) === name;
      }), stage + ' 两个终端保留各自的变量', 20000);
    }
    await agent(save('agent'));
    await user(save('user'));
    await verify('before');
    if (windows) {
      await assert.rejects(f.call('uninstall'), /仍有终端/);
      assert.equal((await web.call('env.status', {})).environmentId, environmentId);
    }
    web.dispose();
    await f.call('restart');
    web = connect();
    assert.equal((await web.call('env.status', {})).environmentId, environmentId);
    const resumed = await terminals();
    assert.equal(resumed.agent.record.pid, first.agent.record.pid);
    assert.equal(resumed.users[0].record.id, terminal.id);
    assert.equal(resumed.users[0].record.pid, first.users[0].record.pid);
    await verify('after');
    await web.call('terminal.close', { terminalId: terminal.id });
    await agent('exit 0\r');
    await until(async () => (await terminals()).agent?.record.endedAt != null, '测试终端退出', 20000);
    assert.equal((await terminals()).users.filter(item => !item.record.endedAt).length, 0);
  } finally {
    web.dispose();
    const paths = terminalHostPaths(f.env.MARINA_DATA_DIR);
    const client = await connectTerminalHost({ paths }).catch(() => null);
    try { await client?.shutdown(); } finally { client?.close(); }
  }
}

test('FR-INS-01、02、09 单文件本机安装、重复启动、独立终端、备份还原与卸载', { timeout: 240000 }, async t => {
  const binary = resolve(process.env.MARINA_ACCEPT_BINARY ?? join(import.meta.dirname, '../../../apps/desktop/resources/marina.exe'));
  assert.ok(windows || process.env.MARINA_ACCEPT_BINARY, '当前平台需显式指定本机测试产物');
  assert.ok(existsSync(binary), '请先构建单文件');
  // Windows 的公用临时目录可能允许多用户写入。与实际安装时一样，在当前账号的私有目录里测试。
  const root = realpathSync(mkdtempSync(join(windows ? homedir() : tmpdir(), '.marina-accept-')));
  const f = fixture(root, binary);
  let stopped = false;
  try {
    f.env.MARINA_PORT = String(await pickFreePort());
    const starts = await Promise.all([f.call('start'), f.call('start')]);
    assert.ok(starts.every(value => value.includes(f.url())));
    assert.equal(starts.filter(value => value.includes('服务端已启动')).length, 1);
    assert.equal(readdirSync(join(f.home, 'standalone')).length, 1);
    const pid = read(join(f.home, 'run/server.pid'));
    assert.match(await f.call('doctor'), /运行时 +正常/);
    assert.ok((await f.call('status')).includes(f.url()));
    assert.equal(read(join(f.home, 'run/server.pid')), pid);
    await checkLocalWeb(t, f.url());
    const status = JSON.parse(await f.call('env', 'status', '--json'));
    assert.ok(status.ok && status.data.environmentId);
    await exerciseShell(f, status.data.environmentId);
    await checkRestore(f, status.data.environmentId);
    await f.call('stop');
    stopped = true;
    assert.equal(existsSync(join(f.home, 'run/server.pid')), false);
    assert.match(await f.call('status'), /未运行.*ruddan start/);
    if (windows) assert.doesNotMatch(await f.call('help'), /service install/);
    const result = await f.call('env', 'status', '--json').catch(error => error);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stdout).error.code, 'not_running');
    assert.equal(JSON.parse(await f.call('env', 'list', '--json')).ok, true);
    await f.call('uninstall');
    assert.equal(readdirSync(join(f.home, 'standalone')).length, 0);
    assert.ok(existsSync(f.env.MARINA_DATA_DIR));
    t.diagnostic('已验证 ' + process.platform + '-' + process.arch + ' 当前平台的实际进程');
  } finally {
    if (!stopped) await f.call('stop').catch(() => {});
    rmSync(root, { recursive: true, force: true, maxRetries: 6 });
  }
});
