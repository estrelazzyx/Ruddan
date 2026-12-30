// FR-ENV-01、11。升级不换服务入口，两个命令指向同一安装。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { linkOnPath, prepareCommands } from '../install.mjs';
import { layout, marinaHome } from '../lib/paths.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ruddan-names-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, '用户 目录', '.marina');
  assert.equal(marinaHome({ MARINA_HOME: home }), home);
  const dirs = layout(home);
  const path = join(root, 'path');
  for (const dir of [dirs.bin, dirs.data, path]) mkdirSync(dir, { recursive: true });
  return { dirs, path, legacy: join(dirs.bin, 'marina'), primary: join(dirs.bin, 'ruddan') };
}

test('FR-ENV-11 老服务启动器不变，ruddan 与 marina 执行同一文件', t => {
  const { dirs, path, legacy, primary } = fixture(t);
  writeFileSync(legacy, '#!/bin/sh\nprintf "%s" "$1"\n', { mode: 0o755 });
  const state = join(dirs.data, 'existing');
  writeFileSync(state, '旧环境');
  const original = statSync(legacy);
  for (let install = 0; install < 2; install++) {
    assert.equal(prepareCommands(dirs), primary);
    assert.equal(readlinkSync(primary), 'marina');
    assert.equal(statSync(primary).ino, original.ino);
    assert.equal(statSync(legacy).mtimeMs, original.mtimeMs);
    for (const name of ['ruddan', 'marina']) {
      const command = linkOnPath(dirs, name, [path]);
      assert.equal(execFileSync(command, ['一段 参数'], { encoding: 'utf8' }), '一段 参数');
    }
  }
  assert.equal(readFileSync(state, 'utf8'), '旧环境');
});

test('FR-INS-01 不替换已有同名命令、断链或第三方程序，不创建额外别名', t => {
  const { dirs, path, primary } = fixture(t);
  writeFileSync(primary, '已有内容');
  assert.throws(() => prepareCommands(dirs), /未覆盖/);
  assert.equal(readFileSync(primary, 'utf8'), '已有内容');
  const old = join(path, 'marina');
  const entry = join(path, 'ruddan');
  writeFileSync(entry, '其他程序');
  symlinkSync('moved', old);
  for (const name of ['ruddan', 'marina']) assert.equal(linkOnPath(dirs, name, [path]), '');
  assert.equal(readFileSync(entry, 'utf8'), '其他程序');
  assert.equal(readlinkSync(old), 'moved');
  assert.throws(() => linkOnPath(dirs, 'another', [path]), /未知/);
  assert.equal(existsSync(join(path, 'another')), false);
});
