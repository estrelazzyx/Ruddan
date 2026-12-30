import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { checkSidecar, SIDECAR_ENTRIES } from '../src/sidecar.ts';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const write = (path: string, content = 'x', mode?: number): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, mode === undefined ? {} : { mode });
};

/** 一份齐全的、装好的 Ruddan 根目录。 */
function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'marina-sidecar-'));
  homes.push(home);
  write(join(home, 'runtime', 'node', 'bin', 'node'), '#!/bin/sh\n', 0o755);
  write(join(home, 'bin', 'marina'), '#!/bin/sh\n', 0o755);
  write(join(home, 'app', 'current', 'package.json'), JSON.stringify({ name: 'marina', dependencies: {} }));
  write(join(home, 'app', 'current', 'apps', 'server', 'src', 'main.ts'), 'export {};\n');
  write(join(home, 'app', 'current', 'apps', 'server', 'package.json'), JSON.stringify({ dependencies: { ws: '^8', 'node-pty': '^1' } }));
  write(join(home, 'app', 'current', 'apps', 'web', 'dist', 'index.html'), '<!doctype html>\n');
  write(join(home, 'app', 'current', 'apps', 'cli', 'src', 'main.ts'), 'export {};\n');
  write(join(home, 'app', 'current', 'apps', 'desktop', 'scripts', 'install-bundle.mjs'), '// first run\n');
  write(join(home, 'app', 'current', 'packages', 'contracts', 'src', 'index.ts'), 'export {};\n');
  write(join(home, 'app', 'current', 'install', 'lib', 'launcher.mjs'), '// launcher\n');
  write(join(home, 'app', 'current', 'node_modules', 'ws', 'package.json'), '{"name":"ws"}');
  write(join(home, 'app', 'current', 'node_modules', 'node-pty', 'package.json'), '{"name":"node-pty"}');
  write(join(home, 'app', 'current', 'node_modules', 'node-pty', 'build', 'Release', 'pty.node'), 'binary');
  // 工作区包是相对链接，指回 packages/。
  mkdirSync(join(home, 'app', 'current', 'node_modules', '@marina'), { recursive: true });
  symlinkSync(join('..', '..', '..', 'packages', 'contracts'), join(home, 'app', 'current', 'node_modules', '@marina', 'contracts'));
  return home;
}

describe('核对一份装好的 Ruddan 能不能给桌面壳当 sidecar', () => {
  it('齐全的通过：没有缺项，也没有警告；清单就是那十样（八样必须，两样可选）', () => {
    const check = checkSidecar({ home: makeHome() });
    assert.equal(check.ok, true);
    assert.deepEqual(check.missing, []);
    assert.deepEqual(check.warnings, []);
    assert.deepEqual(check.entries, SIDECAR_ENTRIES);
    assert.equal(SIDECAR_ENTRIES.length, 10);
    assert.equal(SIDECAR_ENTRIES.filter((entry) => entry.required).length, 8, '命令行与桌面壳自己的脚本不是必须的');
  });

  it('缺了必须的东西就一条条列出来，每条都说是什么、干什么用', () => {
    const home = mkdtempSync(join(tmpdir(), 'marina-sidecar-empty-'));
    homes.push(home);
    const check = checkSidecar({ home });
    assert.equal(check.ok, false);
    assert.ok(check.missing.length >= 8);
    for (const line of check.missing) assert.match(line, /^.+（.+）$/, line);
    assert.ok(check.missing.some((line) => line.startsWith('app/current/apps/web/dist/')), '没有界面就不能打出去');
  });

  it('缺了命令行只是警告：应用起得来', () => {
    const home = makeHome();
    rmSync(join(home, 'app', 'current', 'apps', 'cli'), { recursive: true });
    const check = checkSidecar({ home });
    assert.equal(check.ok, true);
    assert.equal(check.warnings.length, 1);
    assert.match(check.warnings[0] ?? '', /apps\/cli\/.*起得来/);
  });

  it('目录在、东西不在：Node 可执行文件、服务端入口、启动器的实现', () => {
    const home = makeHome();
    unlinkSync(join(home, 'runtime', 'node', 'bin', 'node'));
    unlinkSync(join(home, 'app', 'current', 'apps', 'server', 'src', 'main.ts'));
    unlinkSync(join(home, 'app', 'current', 'install', 'lib', 'launcher.mjs'));
    const check = checkSidecar({ home });
    assert.equal(check.ok, false);
    assert.deepEqual(check.missing, [
      'runtime/node/bin/node（Node 可执行文件本身）',
      'app/current/apps/server/src/main.ts（服务端入口）',
      'app/current/install/lib/launcher.mjs（启动器的实现；bin/marina 只是它的壳）',
    ]);
  });

  it('执行权限丢了也算缺：上传、解压、复制都可能把它弄丢，丢了服务端起不来', () => {
    const home = makeHome();
    chmodSync(join(home, 'bin', 'marina'), 0o644);
    chmodSync(join(home, 'runtime', 'node', 'bin', 'node'), 0o644);
    const check = checkSidecar({ home });
    assert.equal(check.ok, false);
    assert.deepEqual(check.missing, ['runtime/node/bin/node 不可执行：打包时丢了执行权限', 'bin/marina 不可执行：打包时丢了执行权限']);
    // Windows 上没有执行位这回事。
    assert.equal(checkSidecar({ home, platform: 'win32' }).missing.some((line) => line.includes('不可执行')), false);
  });

  it('生产依赖逐个核对：两处 node_modules 里都没有才算缺', () => {
    const home = makeHome();
    rmSync(join(home, 'app', 'current', 'node_modules', 'ws'), { recursive: true });
    let check = checkSidecar({ home });
    assert.equal(check.ok, false);
    assert.ok(check.missing.some((line) => line.startsWith('ws（app/current/apps/server/package.json')));

    // 留在 apps/server 自己的下面也认。
    write(join(home, 'app', 'current', 'apps', 'server', 'node_modules', 'ws', 'package.json'), '{"name":"ws"}');
    check = checkSidecar({ home });
    assert.equal(check.ok, true, check.missing.join('；'));
  });

  it('工作区包的链接指向开发机的绝对路径：换一台机器就断了，要警告', () => {
    const home = makeHome();
    const link = join(home, 'app', 'current', 'node_modules', '@marina', 'contracts');
    unlinkSync(link);
    symlinkSync(join(home, 'app', 'current', 'packages', 'contracts'), link);
    const check = checkSidecar({ home });
    assert.equal(check.ok, true, '不影响这台机器上启动，所以是警告');
    assert.equal(check.warnings.length, 1);
    assert.match(check.warnings[0] ?? '', /@marina\/contracts 指向绝对路径.*换一台机器就断了/);
  });

  it('原生模块没有编译好：应用起得来、伪终端起不来，要警告', () => {
    const home = makeHome();
    unlinkSync(join(home, 'app', 'current', 'node_modules', 'node-pty', 'build', 'Release', 'pty.node'));
    const check = checkSidecar({ home });
    assert.equal(check.ok, true);
    assert.equal(check.warnings.length, 1);
    assert.match(check.warnings[0] ?? '', /node-pty.*伪终端起不来/);
  });

  it('Windows 上找的是 node.exe', () => {
    const home = makeHome();
    write(join(home, 'runtime', 'node', 'bin', 'node.exe'), 'exe');
    const check = checkSidecar({ home, platform: 'win32' });
    assert.equal(check.missing.some((line) => line.includes('node.exe')), false);
    assert.equal(check.ok, true, check.missing.join('；'));
    const missing = checkSidecar({ home: makeHome(), platform: 'win32' });
    assert.ok(missing.missing.some((line) => line.startsWith('runtime/node/bin/node.exe')));
  });
});
