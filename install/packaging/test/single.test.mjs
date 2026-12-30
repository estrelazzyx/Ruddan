// FR-INS-09、FR-ENV-01、FR-ENV-03、FR-ENV-11。真实单文件与重启另见 ../single/accept.mjs。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { matchesServerArgs, renderPlist, renderUnit, serviceFilePath, serviceInstalled } from '../../lib/runtime.mjs';
import { buildSingle } from '../single/build.mjs';

test('FR-INS-09 单文件需要显式输出位置，已有文件或校验签名均不覆盖', t => {
  const dir = mkdtempSync(join(tmpdir(), 'single-output-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => buildSingle({}), /用法/);
  for (const suffix of ['', '.sig']) {
    const out = join(dir, suffix ? 'signed' : 'marina');
    writeFileSync(out + suffix, '保留');
    assert.throws(() => buildSingle({ out }), /已经存在/);
    assert.equal(existsSync(out + suffix), true);
  }
});

test('FR-INS-02 FR-ENV-03 单文件与目录版按原始进程参数核对私有 Node、入口和安装位置', () => {
  const home = '/tmp/工作 目录 & 100%';
  const base = join(home, 'standalone', 'a'.repeat(64));
  const args = dir => [join(dir, 'runtime/node/bin/node'), join(dir, 'app/current/apps/server/src/main.ts')];
  assert.ok(matchesServerArgs(args(home), home));
  assert.ok(matchesServerArgs(args(base), home));
  assert.ok(matchesServerArgs(args(base), base));
  assert.ok(!matchesServerArgs(args(home + '2'), home));
  assert.ok(!matchesServerArgs(args(base + 'b'), home));
  assert.ok(!matchesServerArgs([args(home)[0], args(base)[1]], home));
  assert.ok(!matchesServerArgs(['/bin/echo', ...args(home)], home));
  assert.ok(!matchesServerArgs([''], home));
});

test('FR-ENV-01 FR-ENV-03 同一用户多个安装目录只识别自己注册的服务，能保留空格和非默认状态目录', t => {
  const root = mkdtempSync(join(tmpdir(), 'single-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, '工作 & 测试 100% $name');
  const bin = join(home, 'bin/marina');
  const data = join(root, '其他数据');
  for (const [kind, content] of [
    ['launchd', renderPlist(home, bin, { MARINA_DATA_DIR: data })],
    ['systemd', renderUnit(home, bin, data)],
  ]) {
    const file = serviceFilePath(home, kind, root);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    assert.equal(serviceInstalled(home, root), kind);
    assert.equal(serviceInstalled(join(home, 'other'), root), '');
    assert.match(content, /MARINA_DATA_DIR/);
    assert.ok(content.includes(data));
    if (kind === 'systemd') {
      assert.ok(content.includes('100%% $name/bin/marina" __run'));
      assert.ok(content.includes('Type=exec\nExecStart='));
      assert.ok(content.includes('Environment="MARINA_HOME=' + home.replace('%', '%%') + '"'));
      assert.throws(() => renderUnit(home, bin + '\n换行'), /换行/);
      writeFileSync(file, '[Service]\nWorkingDirectory=' + home + '\n');
      assert.equal(serviceInstalled(home, root), 'systemd', '识别旧版服务文件');
    } else {
      assert.match(content, /工作 &amp; 测试/);
    }
    rmSync(file);
  }
});
