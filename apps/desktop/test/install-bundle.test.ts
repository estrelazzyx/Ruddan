import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { compareVersions, installFromBundle, InstallError } from '../src/install-bundle.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `marina-install-${prefix}-`));
  dirs.push(dir);
  return dir;
};
const write = (path: string, content: string, mode?: number): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, mode === undefined ? {} : { mode });
};

/** 应用包里带的那份 Ruddan：齐全，带一个只会回一句话的 install.mjs（真的那个在 install/，这里只验证「用的是它的函数」）。 */
function makeBundle(version = '0.1.0'): string {
  const from = temp('bundle');
  write(join(from, 'runtime', 'node', 'bin', 'node'), 'node binary\n', 0o755);
  write(join(from, 'bin', 'marina'), 'bundled launcher\n', 0o755);
  write(join(from, 'app', 'current', 'package.json'), JSON.stringify({ name: 'marina', version, dependencies: {} }));
  write(join(from, 'app', 'current', 'apps', 'server', 'src', 'main.ts'), 'server\n');
  write(join(from, 'app', 'current', 'apps', 'server', 'package.json'), '{"dependencies":{}}');
  write(join(from, 'app', 'current', 'apps', 'web', 'dist', 'index.html'), 'ui\n');
  write(join(from, 'app', 'current', 'packages', 'contracts', 'src', 'index.ts'), 'contracts\n');
  write(join(from, 'app', 'current', 'install', 'lib', 'launcher.mjs'), 'launcher lib\n');
  write(
    join(from, 'app', 'current', 'install', 'install.mjs'),
    "export function renderLauncher(home) {\n  return `#!/bin/sh\\nMARINA_HOME=${home}\\n`;\n}\n",
  );
  mkdirSync(join(from, 'app', 'current', 'node_modules', 'ws'), { recursive: true });
  return from;
}

/** 用户已经装过的样子：一个「当前版本」链接指向某个版本目录。 */
function installed(home: string, version: string): void {
  write(join(home, 'app', 'releases', `cli-${version}`, 'package.json'), JSON.stringify({ version }));
  write(join(home, 'app', 'releases', `cli-${version}`, 'marker.txt'), `cli ${version}`);
  mkdirSync(join(home, 'app'), { recursive: true });
  symlinkTo(join(home, 'app', 'current'), join('releases', `cli-${version}`));
}

function symlinkTo(link: string, target: string): void {
  // 测试里不引 node:fs 的 symlinkSync 之外的东西：直接用 write 不到，得真的建链接。
  symlinkSyncSafe(link, target);
}

import { symlinkSync as nodeSymlinkSync } from 'node:fs';
function symlinkSyncSafe(link: string, target: string): void {
  nodeSymlinkSync(target, link);
}

describe('首次运行：把应用包里的 Ruddan 装到用户的安装根目录', () => {
  it('全新的安装根目录：装上程序副本（当前版本是相对链接）、私有 Node、启动器；状态目录只建不碰', async () => {
    const from = makeBundle('0.1.0');
    const home = temp('home');
    write(join(home, 'data', 'marina.db'), 'user data');
    const report = await installFromBundle({ from, home });
    assert.deepEqual(report, {
      home,
      version: '0.1.0',
      release: join(home, 'app', 'releases', 'desktop-0.1.0'),
      runtimeInstalled: true,
      launcher: 'written',
      kept: [],
    });
    assert.equal(readlinkSync(join(home, 'app', 'current')), join('releases', 'desktop-0.1.0'), '相对链接：整个目录搬走也连得上');
    assert.equal(existsSync(join(home, 'app', 'current', 'apps', 'server', 'src', 'main.ts')), true);
    assert.equal(existsSync(join(home, 'app', 'current', 'node_modules', 'ws')), true, '生产依赖跟着程序副本走');
    assert.equal(existsSync(join(home, 'runtime', 'node', 'bin', 'node')), true);
    const launcher = join(home, 'bin', 'marina');
    assert.equal((statSync(launcher).mode & 0o111) !== 0, true, '启动器可执行');
    assert.equal(readFileSync(launcher, 'utf8'), `#!/bin/sh\nMARINA_HOME=${home}\n`, '内容来自应用包里那份 install.mjs 的 renderLauncher');
    // 应用包里自带的那个启动器没有被照搬：它指向的是应用包里的路径。
    assert.equal(readFileSync(launcher, 'utf8').includes('bundled launcher'), false);
    assert.equal(readlinkSync(join(home, 'bin', 'ruddan')), 'marina');
    assert.equal(readFileSync(join(home, 'data', 'marina.db'), 'utf8'), 'user data', '数据目录一个字节都不碰');
    for (const name of ['log', 'run']) assert.equal(statSync(join(home, name)).mode & 0o077, 0, `${name} 新建的，只有本人可进`);
    // data 是测试事先建的，权限是原来的：这里只建目录，不改已有目录的权限（那也是「不碰」）。
    assert.equal(statSync(join(home, 'data')).mode & 0o077, 0o55);
    assert.equal(existsSync(join(home, 'app', 'releases', '.desktop-0.1.0.tmp-' + String(process.pid))), false, '临时目录没有留下');
  });

  it('再运行一次：什么都不换、什么都不重写', async () => {
    const from = makeBundle('0.1.0');
    const home = temp('home');
    await installFromBundle({ from, home });
    const launcherBefore = statSync(join(home, 'bin', 'marina')).mtimeMs;
    const report = await installFromBundle({ from, home });
    assert.equal(report.release, null);
    assert.equal(report.runtimeInstalled, false);
    assert.equal(report.launcher, 'kept');
    assert.equal(report.kept.length, 3);
    assert.equal(statSync(join(home, 'bin', 'marina')).mtimeMs, launcherBefore, '启动器没有被重写');
  });

  it('不降级：用户装的版本更新就不换；用户的旧版本才换上去，旧目录留着（清理归安装器）', async () => {
    const newer = temp('home');
    installed(newer, '0.2.0');
    const kept = await installFromBundle({ from: makeBundle('0.1.0'), home: newer });
    assert.equal(kept.release, null);
    assert.equal(readlinkSync(join(newer, 'app', 'current')), join('releases', 'cli-0.2.0'));
    assert.ok(kept.kept.some((line) => /已经是 0\.2\.0.*不降级/.test(line)));

    const older = temp('home');
    installed(older, '0.0.9');
    const upgraded = await installFromBundle({ from: makeBundle('0.1.0'), home: older });
    assert.notEqual(upgraded.release, null);
    assert.equal(readlinkSync(join(older, 'app', 'current')), join('releases', 'desktop-0.1.0'));
    assert.equal(existsSync(join(older, 'app', 'releases', 'cli-0.0.9', 'marker.txt')), true, '旧版本的目录没有删');
  });

  it('已有的启动器与私有的 Node 不动：后台服务可能正指着它们（FR-ENV-11）', async () => {
    const from = makeBundle('0.1.0');
    const home = temp('home');
    write(join(home, 'bin', 'marina'), 'user launcher\n', 0o755);
    write(join(home, 'runtime', 'node', 'bin', 'node'), 'user node\n', 0o755);
    const report = await installFromBundle({ from, home });
    assert.equal(report.launcher, 'kept');
    assert.equal(report.runtimeInstalled, false);
    assert.equal(readFileSync(join(home, 'bin', 'marina'), 'utf8'), 'user launcher\n');
    assert.equal(readFileSync(join(home, 'runtime', 'node', 'bin', 'node'), 'utf8'), 'user node\n');
  });

  it('「当前版本」是个真实目录（开发时直接用仓库）：不碰它', async () => {
    const from = makeBundle('0.1.0');
    const home = temp('home');
    write(join(home, 'app', 'current', 'package.json'), '{"version":"0.0.1-dev"}');
    write(join(home, 'app', 'current', 'keep.txt'), 'dev checkout');
    const report = await installFromBundle({ from, home });
    assert.equal(report.release, null);
    assert.equal(existsSync(join(home, 'app', 'current', 'keep.txt')), true);
    assert.equal(statSync(join(home, 'app', 'current')).isSymbolicLink(), false);
  });

  it('应用包里的 Ruddan 不完整、或者生成不了启动器：在动任何东西之前就停下', async () => {
    const broken = temp('broken');
    write(join(broken, 'app', 'current', 'package.json'), '{"version":"0.1.0"}');
    const home = temp('home');
    await assert.rejects(installFromBundle({ from: broken, home }), (error: unknown) => error instanceof InstallError && /不完整.*缺：/.test(error.message));
    assert.equal(existsSync(join(home, 'app')), false, '什么都没装');

    const noInstaller = makeBundle('0.1.0');
    rmSync(join(noInstaller, 'app', 'current', 'install', 'install.mjs'));
    const other = temp('home');
    await assert.rejects(installFromBundle({ from: noInstaller, home: other }), /生成不了启动器。没有安装/);
    assert.equal(existsSync(join(other, 'app', 'releases', 'desktop-0.1.0')), false, '程序副本也没有装：不留装了一半的状态');
  });

  it('版本号的比较', () => {
    assert.equal(compareVersions('0.1.0', '0.1.0'), 0);
    assert.equal(compareVersions('0.2.0', '0.1.9'), 1);
    assert.equal(compareVersions('0.0.9', '0.1.0'), -1);
    assert.equal(compareVersions('1.0', '1.0.0'), 0);
    assert.equal(compareVersions('0.1', '0.1.1'), -1);
    assert.equal(compareVersions('x', '0'), 0, '比不了的段当 0');
  });
});
