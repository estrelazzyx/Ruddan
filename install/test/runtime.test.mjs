// 安装器与启动器的单元测试。可单独运行 node --test install/test/runtime.test.mjs。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import test from 'node:test';
import { renderLauncher, pruneReleases, switchCurrent } from '../install.mjs';
import { NODE_VERSION, cliEntry, layout, nodeDownloadUrl, platformKey, serverEntry } from '../lib/paths.mjs';
import {
  LOOPBACK, canListen, choosePort, findOnPath, isAlive, isMarinaServer, parseLoginPath, pickFreePort,
  readPid, readPort, renderPlist, renderUnit, serverPath, serviceInstalled, writeFileAtomic,
} from '../lib/runtime.mjs';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'marina-install-test-'));
}

test('platformKey：把平台映射成 Node 发行包的后缀', () => {
  assert.equal(platformKey('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(platformKey('linux', 'x64'), 'linux-x64');
  assert.throws(() => platformKey('win32', 'x64'), /暂不支持/);
  assert.equal(nodeDownloadUrl('darwin-arm64'), `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-arm64.tar.gz`);
});

test('layout：数据目录可以被单独指定，其余都在安装根目录下', () => {
  const dirs = layout('/opt/marina', '/data/marina');
  assert.equal(dirs.data, '/data/marina');
  assert.equal(dirs.current, '/opt/marina/app/current');
  assert.equal(dirs.nodeBin, '/opt/marina/runtime/node/bin');
  assert.equal(serverEntry('/opt/marina'), '/opt/marina/app/current/apps/server/src/main.ts');
});

test('空闲端口：系统分配的端口确实能监听', async () => {
  const port = await pickFreePort();
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  assert.equal(await canListen(LOOPBACK, port), true);
});

test('空闲端口：被占用的端口认出来不空闲', async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, LOOPBACK, resolve));
  const { port } = server.address();
  try {
    assert.equal(await canListen(LOOPBACK, port), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('choosePort：上次的端口还空闲就沿用，不空闲才换', async () => {
  const dir = tempDir();
  try {
    const portFile = join(dir, 'server.port');
    writeFileSync(portFile, '0\n');
    const fresh = await choosePort(portFile, 0);
    assert.ok(fresh > 0);

    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, LOOPBACK, resolve));
    const busy = server.address().port;
    try {
      writeFileSync(portFile, `${busy}\n`);
      const changed = await choosePort(portFile, 0);
      assert.notEqual(changed, busy);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('状态文件：读出来的进程号和端口要合法，残缺内容按没有处理', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'state');
    assert.equal(readPid(file), 0);
    writeFileAtomic(file, '4242\n');
    assert.equal(readPid(file), 4242);
    assert.equal(readPort(file), 4242);
    writeFileAtomic(file, 'not-a-number');
    assert.equal(readPid(file), 0);
    writeFileAtomic(file, '70000');
    assert.equal(readPort(file), 0);
    // 改名之后不留临时文件。
    assert.equal(existsSync(`${file}.${process.pid}.tmp`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('进程：认得出自己，也认不出别人是服务端', () => {
  assert.equal(isAlive(process.pid), true);
  assert.equal(isAlive(0), false);
  assert.equal(isMarinaServer(process.pid, ''), false);
});

test('登录 shell 的搜索路径：只取带标记的那一行', () => {
  const out = `欢迎\nLast login: yesterday\n__MARINA_PATH__/usr/bin:/opt/tools/bin\n`;
  assert.equal(parseLoginPath(out), '/usr/bin:/opt/tools/bin');
  assert.equal(parseLoginPath('什么都没有'), '');
});

test('登录 shell 的搜索路径：这台机器上真的能取到', { timeout: 15000 }, () => {
  const paths = parseLoginPath(
    spawnSync(process.env.SHELL || '/bin/sh', ['-lic', 'echo __MARINA_PATH__"$PATH"'], { encoding: 'utf8', env: { ...process.env, HISTFILE: '/dev/null', TERM: 'dumb' } }).stdout,
  );
  assert.ok(paths.includes('/'), `取到的路径是“${paths}”`);
});

test('serverPath：私有 Node 排在用户工具链后面，且不重复', () => {
  assert.equal(serverPath('/usr/bin:/bin', '/m/runtime/node/bin'), '/usr/bin:/bin:/m/runtime/node/bin');
  assert.equal(serverPath('/usr/bin:/m/runtime/node/bin', '/m/runtime/node/bin'), '/usr/bin:/m/runtime/node/bin');
  assert.equal(serverPath('', '/m/runtime/node/bin'), '/m/runtime/node/bin');
});

test('findOnPath：跳过缺少执行权限的文件，按给定目录顺序选第一个可执行文件', t => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [plain, first, second] = ['普通', '目录 一', '目录 二'].map(name => join(root, name));
  for (const dir of [plain, first, second]) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'tool'), '#!/bin/sh\n', { mode: dir === plain ? 0o600 : 0o700 });
  }
  assert.equal(findOnPath('tool', [plain, first, second].join(':')), join(first, 'tool'));
  assert.equal(findOnPath('tool', [second, first].join(':')), join(second, 'tool'));
  assert.equal(findOnPath('missing', first), '');
  assert.equal(findOnPath('tool', ''), '');
});

test('后台服务文件：launchd 从稳定的启动器路径启动，并且转义特殊字符', () => {
  const plist = renderPlist('/Users/a/.marina', '/Users/a/.marina/bin/marina');
  assert.match(plist, /<string>\/Users\/a\/\.marina\/bin\/marina<\/string>/);
  assert.match(plist, /<string>__run<\/string>/);
  assert.ok(plist.startsWith('<?xml version="1.0"'), '是一份属性列表');
  assert.match(renderPlist('/a&b', '/x'), /\/a&amp;b/);
  const unit = renderUnit('/home/a/.marina', '/home/a/.marina/bin/marina');
  assert.match(unit, /ExecStart=\/home\/a\/\.marina\/bin\/marina __run/);
  assert.match(unit, /Restart=on-failure/);
  const emptyHome = tempDir();
  try {
    assert.equal(serviceInstalled('/x', emptyHome), '');
  } finally {
    rmSync(emptyHome, { recursive: true, force: true });
  }
});

test('启动器的壳：写死了安装位置，调用时不依赖外部环境', () => {
  const script = renderLauncher("/Users/a b/.marina");
  assert.match(script, /^#!\/bin\/sh\n/);
  assert.match(script, /MARINA_HOME='\/Users\/a b\/\.marina'/);
  assert.match(script, /\/runtime\/node\/bin\/node' '\/Users\/a b\/\.marina\/app\/current\/install\/lib\/launcher\.mjs' "\$@"/);
  const quoted = renderLauncher("/it's/.marina");
  assert.ok(quoted.includes(`'\\''`), '路径里的单引号要被转义');
});

test('切换当前版本：原子覆盖，遇到真实目录就拒绝', () => {
  const dir = tempDir();
  try {
    const first = join(dir, 'r1');
    const second = join(dir, 'r2');
    mkdirSync(first);
    mkdirSync(second);
    mkdirSync(join(second, 'keep'));
    const link = join(dir, 'current');
    switchCurrent(first, link);
    switchCurrent(second, link);
    assert.equal(readlink(link), second);
    assert.equal(existsSync(join(dir, 'current', 'keep')), true, '链接指向新副本后能看到里面的内容');

    mkdirSync(join(dir, 'releases'));
    mkdirSync(join(dir, 'releases', 'a'));
    mkdirSync(join(dir, 'releases', 'b'));
    mkdirSync(join(dir, 'releases', 'c'));
    mkdirSync(join(dir, 'releases', 'd'));
    pruneReleases(join(dir, 'releases'), join(dir, 'releases', 'a'), 3);
    // a 是正在使用的副本，即使最旧也不删；只删掉 b。
    assert.deepEqual(listNames(join(dir, 'releases')), ['a', 'c', 'd']);

    rmSync(link);
    mkdirSync(link);
    assert.throws(() => switchCurrent(first, link), /不是链接/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readlink(link) {
  return spawnSync('readlink', [link], { encoding: 'utf8' }).stdout.trim();
}

function listNames(dir) {
  return spawnSync('ls', ['-1', dir], { encoding: 'utf8' }).stdout.trim().split('\n');
}

test('命令行扩展的入口：按 package.json 的 bin 声明找，找不到返回空', () => {
  const dir = tempDir();
  try {
    const cliDir = join(dir, 'app', 'releases', 'r1', 'apps', 'cli');
    mkdirSync(cliDir, { recursive: true });
    // current 是指向 r1 的链接。
    symlinkSync(join(dir, 'app', 'releases', 'r1'), join(dir, 'app', 'current'));
    assert.equal(cliEntry(dir), '', '没有 package.json');

    writeFileSync(join(cliDir, 'package.json'), JSON.stringify({ name: '@marina/cli', bin: { marina: './src/main.ts' } }));
    assert.equal(cliEntry(dir), '', '声明了 bin 但文件不存在');

    mkdirSync(join(cliDir, 'src'));
    writeFileSync(join(cliDir, 'src', 'main.ts'), '');
    // 入口经由 current 链接解析，所以路径里带的是 current。
    const throughCurrent = join(dir, 'app', 'current', 'apps', 'cli', 'src', 'main.ts');
    assert.equal(cliEntry(dir), throughCurrent);

    writeFileSync(join(cliDir, 'package.json'), JSON.stringify({ name: '@marina/cli', bin: './src/main.ts' }));
    assert.equal(cliEntry(dir), throughCurrent, 'bin 是字符串时直接就是路径');

    writeFileSync(join(cliDir, 'package.json'), JSON.stringify({ name: '@marina/cli' }));
    assert.equal(cliEntry(dir), '', '没有声明 bin');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('数据目录的权限：只有本人可读写', () => {
  const dir = tempDir();
  try {
    const dirs = layout(dir);
    mkdirSync(dirs.data, { recursive: true, mode: 0o700 });
    assert.equal(statSync(dirs.data).mode & 0o777, 0o700);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
