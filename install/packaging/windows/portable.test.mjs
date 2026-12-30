// 使用当前平台 Node 与 PTY，验证 Windows 发行目录的模块布局。无需创建链接。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { createLiveTransport } from '../../../apps/web/src/lib/live-transport.ts';
import { windowsResources } from '../../../apps/desktop/scripts/windows.mjs';
import { singleFiles } from '../single/files.mjs';
import { architecture, checkPtyArchitecture, portableEntries, windowsTarget } from './portable.mjs';

const root = resolve(import.meta.dirname, '../../..');

test('FR-RMT-02 GNU 安装器必须带同架构的 WebView2 加载器，MSVC 保持静态链接', () => {
  const metadata = () => ({ packages: [{ name: 'webview2-com-sys', manifest_path: join(root, 'Cargo.toml') }] });
  const pe = arch => readFileSync(join(root, 'node_modules/node-pty/prebuilds/win32-' + arch, 'conpty.node'));
  for (const [target, arch] of [['x86_64', 'x64'], ['aarch64', 'arm64']]) {
    const wrong = arch === 'x64' ? 'arm64' : 'x64';
    const triple = target + '-pc-windows-gnullvm';
    const path = join(root, arch, 'WebView2Loader.dll');
    assert.deepEqual(windowsResources(triple, arch, metadata, file => {
      assert.equal(file, path);
      return pe(arch);
    }), { [path]: 'WebView2Loader.dll' });
    assert.deepEqual(windowsResources(target + '-pc-windows-msvc', arch, assert.fail), {});
    assert.throws(() => windowsResources(triple, wrong, metadata), /目标架构不同/);
    assert.throws(() => windowsResources(triple, arch, metadata, () => pe(wrong)), /加载器与桌面程序架构不同/);
    assert.throws(() => windowsResources(triple, arch, () => ({ packages: [] })), /无法确定/);
  }
});

test('FR-INS-01 x64 和 ARM64 终端原生文件不能混装', () => {
  assert.throws(() => architecture(Buffer.alloc(2)), /Windows/);
  assert.throws(() => checkPtyArchitecture([], 'arm64'), /未找到/);
  for (const arch of ['x64', 'arm64']) {
    const base = 'node_modules/node-pty/prebuilds/win32-' + arch;
    const files = ['pty.node', 'conpty.node', 'conpty_console_list.node', 'conpty/conpty.dll',
      'conpty/OpenConsole.exe', 'winpty-agent.exe', 'winpty.dll'];
    const entries = files.map(file => ({ path: 'app/current/' + base + '/' + file, abs: join(root, base, file) }));
    checkPtyArchitecture(entries, arch);
    assert.throws(() => checkPtyArchitecture(entries, arch === 'x64' ? 'arm64' : 'x64'), /与目标架构不符/);
  }
});

test('FR-INS-01 Windows 工作区只用清单内的普通文件，独立服务、网页和命令行可用', { timeout: 60_000 }, async t => {
  const temp = mkdtempSync(join(tmpdir(), 'marina 可携带版-'));
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 4 }));
  const target = process.platform === 'win32' ? windowsTarget(process.execPath) : undefined;
  const { entries, links } = singleFiles(root, process.execPath, target);
  const source = join(temp, 'app/current');
  const generated = portableEntries(root, temp, links, entries);
  assert.ok(generated.some(file => file.path.endsWith('/@marina/terminal-host/entry-paths.mjs')));
  assert.throws(() => portableEntries(root, temp, { '@marina/test': '../test' }, entries), /工作区路径/);
  assert.throws(() => windowsTarget(join(root, 'package.json')), /文件摘要不符/);
  for (const { path, abs } of [...entries, ...generated]) {
    if (!path.startsWith('app/current/')) continue;
    const dest = join(temp, path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(abs, dest);
    assert.ok(lstatSync(dest).isFile());
  }
  const env = { HOME: temp, MARINA_HOME: join(temp, 'home'), MARINA_DATA_DIR: join(temp, 'data'), PATH: '', NODE_PATH: '' };
  if (process.platform === 'win32') Object.assign(env, { SystemRoot: process.env.SystemRoot, TEMP: temp, USERPROFILE: temp });
  const flags = ['--no-global-search-paths'];
  const child = spawn(process.execPath, [...flags, 'apps/server/src/main.ts', '--port', '0'], {
    cwd: source, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stderr.on('data', data => { err += data; });
  const done = once(child, 'exit');
  let timer;
  try {
    const url = await new Promise((resolveURL, reject) => {
      timer = setTimeout(() => reject(new Error('启动超时 ' + err)), 20000);
      child.stdout.on('data', data => {
        out += data;
        const match = /http:\/\/127\.0\.0\.1:\d+(?=\s)/.exec(out);
        if (match) resolveURL(match[0]);
      });
      done.then(() => reject(new Error(err || '提前退出')), reject);
    });
    assert.equal(await (await fetch(url)).text(), readFileSync(join(root, 'apps/web/dist/index.html'), 'utf8'));
    const reply = execFileSync(process.execPath, [...flags, 'apps/cli/src/main.ts', 'env', 'status', '--json'], {
      cwd: source, env: { ...env, MARINA_URL: url }, encoding: 'utf8', timeout: 12000,
    });
    const result = JSON.parse(reply);
    assert.ok(result.ok && result.data.environmentId && out.includes(result.data.environmentId.slice(0, 8)));
    const web = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    try {
      assert.equal((await web.call('env.status', {})).environmentId, result.data.environmentId);
    } finally {
      web.dispose();
    }
    t.diagnostic('普通入口及清单 ' + generated.length + ' 个，服务端和 CLI 确认同一环境');
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
    await done;
  }
});
