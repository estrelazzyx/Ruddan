// 单独运行 node --test install/packaging/single/accept.mjs。只使用测试自己的目录和进程。
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { connectTerminalHost, terminalHostPaths } from '@marina/terminal-host';
import { createLiveTransport } from '../../../apps/web/src/lib/live-transport.ts';
import { until } from '../../../tests/e2e/chrome.mjs';
import { bounded } from '../../../evals/perf/host.mjs';
import { device } from '../../../evals/perf/device.mjs';
import { keygen, loadPublicKey, verifyTarball } from '../release.mjs';
import { checkLocalWeb, checkRestore } from './checks.mjs';

const run = promisify(execFile);
const text = path => readFileSync(path, 'utf8').trim();
function mock(tools, name, body) {
  writeFileSync(join(tools, name), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o700 });
}

function setup(root, binary) {
  const tools = join(root, 'tools');
  const home = join(root, '本机 目录 & 数据');
  mkdirSync(tools);
  for (const name of ['open', 'xdg-open']) mock(tools, name, 'echo "$1" > "$HOME/opened"');
  mock(tools, 'launchctl', 'echo "$1" >> "$HOME/launchctl.log"');
  mock(tools, 'systemctl', 'echo "$1" >> "$HOME/systemctl.log"');
  symlinkSync(existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps', join(tools, 'ps'));
  // 保留旧版程序的哨兵。解包、执行和卸载都不能碰它。
  const sentinel = join(home, 'app/current/existing');
  mkdirSync(join(home, 'app/current'), { recursive: true, mode: 0o700 });
  writeFileSync(sentinel, '保留');
  const env = { HOME: root, MARINA_HOME: home, MARINA_DATA_DIR: join(root, '保存数据'), PATH: tools, LANG: 'en_US.UTF-8', TMPDIR: tmpdir() };
  const call = async (...args) => (await run(binary, args, { cwd: root, env, timeout: 45000 })).stdout;
  const url = () => 'http://127.0.0.1:' + text(join(home, 'run/server.port'));
  return { home, root, env, call, url, sentinel };
}

// DP-7。只有在独立的 Linux 回环网络中才能出具无外网验收结果。
function checkLoopback() {
  assert.equal(process.platform, 'linux');
  assert.notEqual(process.getuid(), 0, '单文件测试应当以普通账号运行');
  const devices = text('/proc/net/dev').split('\n').slice(2).map(row => row.split(':', 1)[0].trim());
  assert.deepEqual(devices, ['lo'], '需要只有 lo 的独立网络命名空间');
  assert.ok(networkInterfaces().lo?.some(entry => entry.internal && entry.address === '127.0.0.1'));
}

async function checkLaunch(t, f) {
  const { home, call, root, url } = f;
  const started = performance.now();
  const launches = await Promise.all([call(), call('start'), call('start')]);
  const ms = Math.round(performance.now() - started);
  for (const result of launches) assert.ok(result.includes(url()), result);
  assert.equal(launches.filter(out => out.includes('服务端已启动')).length, 1);
  assert.equal(text(join(root, 'opened')), url());
  assert.equal(readdirSync(join(home, 'standalone')).length, 1);
  await checkLocalWeb(t, url());
  assert.match(await call('doctor'), /运行时 +正常/);
  assert.match(await call('help', 'checkpoint', 'retry'), /--turn/);
  assert.match(await call('help', 'delegate', 'message'), /--attempt/);
  assert.match(await call('--help', 'workspace', 'approve-install'), /--expected-version/);
  assert.equal(JSON.parse(await call('--json', '--version')).command, 'version');
  const status = JSON.parse(await call('env', 'status', '--json'));
  assert.ok(status.ok && status.data.environmentId);
  const pid = text(join(home, 'run/server.pid'));
  await assert.rejects(call('service', 'install'), /已有运行中的进程/);
  assert.equal(text(join(home, 'run/server.pid')), pid);
  assert.equal(existsSync(join(home, 'standalone/service')), false);
  assert.equal((await fetch(url())).status, 200);
  assert.equal(JSON.parse(await call('--json', 'thread', 'list')).data.total, 0);
  t.diagnostic('无系统 Node、npm 和 Go，3 路首次启动共享一个服务，包含解包共 ' + ms + ' ms');
  return status.data.environmentId;
}

// DP-1、DP-2。两个真实 Web 传输客户端和一个独立 CLI 观察同一个服务。
// 只收到列表提示的未订阅连接不得收到正文、游标事件或原始终端数据。
async function checkClients(f, environmentId, threadId) {
  const url = f.url().replace('http:', 'ws:') + '/rpc';
  const active = device(url);
  const idle = device(url);
  try {
    for (const { live } of [active, idle]) {
      assert.equal((await live.call('env.status', {})).environmentId, environmentId);
      assert.equal(live.environmentId, environmentId);
      for (const method of ['thread.get', 'thread.list', 'thread.subscribe', 'thread.send']) {
        assert.ok(live.supports(method), '服务未声明能力 ' + method);
      }
      assert.equal(live.supportsTerminal('agent'), true);
      assert.equal(live.supportsTerminal('user'), true);
    }
    const { thread } = await active.live.call('thread.get', { threadId });
    const tasks = JSON.parse(await f.call('delegate', 'list', threadId, '--json')).data;
    assert.equal(tasks.threadId, threadId);
    assert.deepEqual(tasks.tasks, []);
    const fromCli = JSON.parse(await f.call('thread', 'list', '--json')).data.threads;
    assert.deepEqual(fromCli.map(t => [t.id, t.title]), [[threadId, thread.title]]);
    active.live.watchThread(threadId, thread.lastSeq);
    await active.ready([threadId]);
    await active.live.call('thread.send', { threadId, clientMessageId: 'start', text: '', startOnly: true });
    await until(() => active.received.length > 0, '已订阅的 Web 端收到首个回合事件');
    assert.equal(active.received[0].event.threadId, threadId);
    assert.equal(active.received[0].event.seq, thread.lastSeq + 1);
    // 同连接中的后续应答提供界线，无须靠等待固定时间猜测有没有推送。
    const snapshot = await idle.live.call('thread.get', { threadId });
    assert.ok(snapshot.thread.lastSeq >= active.received[0].event.seq);
    assert.ok(!idle.frames.some(frame => frame.method === 'output' || frame.type === 'thread.event' ||
      frame.type === 'terminal.output'), '未订阅的客户端收到了线程内容');
  } finally {
    active.live.dispose();
    idle.live.dispose();
  }
}

async function checkTerminals(f, environmentId) {
  const { call, url, root } = f;
  const connect = () => createLiveTransport({ url: url().replace('http:', 'ws:') + '/rpc' });
  let admin = connect();
  try {
    const { adapters } = await admin.call('provider.adapters', {});
    for (const id of ['pty', 'claude', 'codex', 'acp', 'opencode']) assert.ok(adapters.some(a => a.id === id));
    const { thread } = await admin.call('thread.create', {
      title: '打包验收', cwd: root, driverId: 'pty', mode: 'supervised', command: ['/bin/sh'],
    });
    const threadId = thread.id;
    const terminals = () => admin.call('terminal.list', { threadId });
    const send = data => admin.call('terminal.input', { threadId, data, session: 'agent' });
    await checkClients(f, environmentId, threadId);
    await until(async () => (await terminals()).agent?.record.pid, '独立 PTY 宿主启动', 20000);
    const first = (await terminals()).agent.record;
    const terminalId = (await admin.call('terminal.createUser', { threadId })).terminal.id;
    const write = data => admin.call('terminal.write', { terminalId, data });
    await send('A=42; echo agent > agent-ready\r');
    await write('A=17; echo shell > user-ready\r');
    await until(() => existsSync(join(root, 'agent-ready')) && existsSync(join(root, 'user-ready')), '两会话都能执行');
    admin.dispose();
    await call('restart');
    admin = connect();
    assert.equal((await admin.call('env.status', {})).environmentId, environmentId);
    assert.equal((await terminals()).agent.record.pid, first.pid);
    assert.equal((await terminals()).users[0].record.id, terminalId);
    await send('echo $((A+1)) > agent-count\r');
    await write('echo $((A+1)) > user-count\r');
    await until(() => ['agent-count', 'user-count'].every(name => existsSync(join(root, name)) && text(join(root, name))),
      '重启后回到两份原有终端');
    assert.equal(text(join(root, 'agent-count')), '43');
    assert.equal(text(join(root, 'user-count')), '18');
    assert.equal(JSON.parse(await call('thread', 'list', '--json')).data.total, 1);
    const list = JSON.parse(await call('checkpoint', 'list', threadId, '--json'));
    assert.equal(list.data.threadId, threadId);
    assert.ok(Array.isArray(list.data.checkpoints));
    await admin.call('terminal.close', { terminalId });
    await send('exit 0\r');
    await until(async () => (await terminals()).agent?.record.endedAt != null, '结束测试启动的 PTY');
  } finally {
    admin.dispose();
    const host = await connectTerminalHost({ paths: terminalHostPaths(f.env.MARINA_DATA_DIR) }).catch(() => null);
    try { await host?.shutdown(); } finally { host?.close(); }
  }
}

async function checkForeground(f, executable, entry) {
  const env = { ...f.env };
  if (entry === '__run') {
    // FR-INS-08。这个程序只在登录 shell 内可见，服务自检不能执行它。
    const bin = join(f.root, '仅登录可见');
    mkdirSync(bin);
    mock(bin, 'codex', 'echo unexpected > "$HOME/provider-ran"');
    mock(f.root, 'login-shell', 'test "$1" = "-lic"\necho "__MARINA_PATH__$HOME/仅登录可见:$PATH"');
    env.SHELL = join(f.root, 'login-shell');
  }
  const child = spawn(executable, [entry], { cwd: f.root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const done = once(child, 'close');
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.resume();
  try {
    await until(async () => {
      if (child.exitCode !== null) throw new Error('前台启动失败');
      if (!existsSync(join(f.home, 'run/server.pid'))) return false;
      return fetch(f.url()).then(r => r.ok, () => false);
    }, '前台服务开始监听', 25000);
    assert.match(await f.call('status'), /服务端 +运行中/);
    if (entry === '__run') {
      await until(() => output.includes('后台服务启动自检') && /运行时 +正常/.test(output) &&
        /后台服务 +已注册/.test(output) && output.includes('发现 1 个：codex'), '后台服务按自己的搜索路径自检');
      assert.equal(existsSync(join(f.root, 'provider-ran')), false);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await bounded(done, '前台进程退出', 20000);
  }
  assert.match(await f.call('status'), /服务端 +未运行/);
}

async function checkService(f, pkg) {
  // 永远使用本测试 PATH 下的占位命令，不注册系统服务。实际执行固定副本 __run。
  await f.call('service', 'install');
  const mac = process.platform === 'darwin';
  const file = join(f.root, mac ? 'Library/LaunchAgents/dev.marina.server.plist' : '.config/systemd/user/marina.service');
  const config = text(file);
  assert.ok(config.includes('MARINA_DATA_DIR') && config.includes(f.env.MARINA_DATA_DIR));
  if (mac) assert.match(text(join(f.root, 'launchctl.log')), /bootstrap/);
  else assert.match(text(join(f.root, 'systemctl.log')), /--user/);
  const pinned = join(f.home, 'standalone/service', pkg.directory, 'marina');
  assert.ok(config.includes(mac ? pinned.replaceAll('&', '&amp;') : pinned));
  assert.equal(statSync(pinned).size, pkg.bytes);
  await assert.rejects(f.call('serve'), /此目录已注册后台服务/);
  await checkForeground(f, pinned, '__run');
  await f.call('service', 'uninstall');
  assert.equal(existsSync(file), false);
}

test('FR-INS-02 FR-INS-09 FR-ENV-01 FR-ENV-03 单文件离线启动、CLI、Web、双终端续接与独立卸载', { timeout: 240000 }, async t => {
  const offline = process.env.MARINA_LOOPBACK_ONLY === '1';
  if (offline) checkLoopback();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'marina-single-')));
  const binary = join(root, '发布 文件', 'ruddan');
  const f = setup(root, binary);
  const key = keygen(join(root, 'signing'));
  let running = false;
  try {
    const result = await run(process.execPath, [join(import.meta.dirname, 'build.mjs'), '--out', binary, '--sign-key', key.privatePath],
      { cwd: root, timeout: 150000 });
    const pkg = JSON.parse(result.stdout);
    t.diagnostic('打包 ' + pkg.files + ' 个文件，产物 ' + pkg.bytes + ' B');
    assert.deepEqual(verifyTarball(binary, { publicKey: loadPublicKey(key.publicPath), sha256: pkg.sha256 }), []);
    // 模拟只拿到二进制的最终用户，运行时不能依赖旁边的签名、开发目录、Node 或 npm。
    rmSync(binary + '.sig');
    running = true;
    const id = await checkLaunch(t, f);
    await checkTerminals(f, id);
    await checkRestore(f, id);
    await f.call('stop');
    running = false;
    await checkForeground(f, binary, 'serve');
    if (process.platform === 'darwin' || existsSync('/run/systemd/system')) await checkService(f, pkg);
    const base = join(f.home, 'standalone', pkg.directory);
    const path = join(base, 'app/current/apps/web/dist/index.html');
    const original = readFileSync(path);
    const damaged = Buffer.from(original);
    damaged[0] ^= 1;
    writeFileSync(path, damaged);
    await assert.rejects(f.call('help'), /文件校验失败/);
    writeFileSync(path, original);
    await f.call('uninstall');
    assert.equal(existsSync(base), false);
    assert.equal(text(f.sentinel), '保留');
    assert.ok(existsSync(f.env.MARINA_DATA_DIR));
    if (offline) {
      checkLoopback();
      t.diagnostic('DP-7 仅回环网络，普通用户完成安装、Web、CLI、原生终端、重启、备份恢复及卸载');
    }
  } finally {
    if (running) await f.call('stop').catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
