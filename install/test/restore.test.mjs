// FR-ENV-06。仅运行临时安装目录里的服务，禁止触及用户的登录服务。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { layout, serverEntry } from '../lib/paths.mjs';

const exec = promisify(execFile);
const launcher = join(import.meta.dirname, '../lib/launcher.mjs');

function fixture(t, observeLock = false) {
  const root = mkdtempSync(join(tmpdir(), 'marina-restore-test-'));
  const home = join(root, 'installation'), data = join(root, 'storage');
  const dirs = layout(home, data);
  const env = { HOME: root, PATH: '/usr/bin:/bin', MARINA_HOME: home, MARINA_DATA_DIR: data, TMPDIR: root };
  const run = (...args) => exec(process.execPath, [launcher, ...args], { env, cwd: root, timeout: 30_000 });
  t.after(async () => {
    if (existsSync(dirs.pidFile)) await run('stop');
    rmSync(root, { recursive: true, force: true });
  });
  const backup = join(dirs.current, 'packages/backup');
  for (const dir of [dirs.run, dirs.nodeBin, dirname(serverEntry(home)), backup, data]) mkdirSync(dir, { recursive: true });
  symlinkSync(process.execPath, join(dirs.nodeBin, 'node'));
  writeFileSync(serverEntry(home), [
    "import { createServer } from 'node:net';",
    "createServer(socket => socket.end()).listen(Number(process.env.MARINA_PORT), '127.0.0.1');",
  ].join('\n'));
  const result = join(home, 'guard.log');
  if (observeLock) {
    // 单独的连接检查恢复和备份子进程执行时，启动器是否仍保护当前数据目录。
    mkdirSync(join(backup, 'src'));
    writeFileSync(join(backup, 'src/cli.ts'), [
      "import { DatabaseSync } from 'node:sqlite';",
      "import { appendFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "const home = process.env.MARINA_HOME;",
      "if (process.argv[2] === 'verify') process.exit(0);",
      "const lock = new DatabaseSync(join(home,'run/launch.sqlite'));",
      "let guarded = false;",
      "try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE; ROLLBACK'); }",
      "catch (error) { if (error.errcode !== 5) throw error; guarded = true; }",
      "finally { lock.close(); }",
      "appendFileSync(join(home, 'guard.log'), process.argv[2] + ' ' + guarded + '\\n');",
    ].join('\n'));
  } else {
    symlinkSync(join(import.meta.dirname, '../../packages/backup/src'), join(backup, 'src'));
  }
  return { run, dirs, data, root, result };
}

test('FR-ENV-06 恢复前先校验备份，缺失或有问题时原服务继续运行', async t => {
  const { run, dirs, root } = fixture(t);
  await run('start');
  const pid = readFileSync(dirs.pidFile, 'utf8');
  const invalid = join(root, 'invalid');
  await assert.rejects(run('restore', invalid), /找不到备份/);
  assert.equal(existsSync(dirs.pidFile), true, '备份缺失不应停止正在运行的服务');
  mkdirSync(invalid);
  await assert.rejects(run('restore', invalid), /清单|manifest/);
  writeFileSync(join(invalid, 'manifest.json'), JSON.stringify({ format: 'marina-backup', formatVersion: 1, files: [] }));
  await assert.rejects(run('restore', invalid), /marina.db/);
  assert.equal(readFileSync(dirs.pidFile, 'utf8'), pid);
  assert.ok(process.kill(Number(pid), 0));
});

test('FR-ENV-06 备份读取和恢复替换数据期间均与启动互斥', async t => {
  const { run, result, root } = fixture(t, true);
  const target = join(root, 'saved');
  await run('backup', target);
  await run('restore', target);
  assert.equal(readFileSync(result, 'utf8'), 'create true\nrestore true\n');
});

test('FR-ENV-06 安装入口可在线备份并恢复到指定目录，恢复前的数据保留在旁边', async t => {
  const { run, dirs, root, data } = fixture(t);
  const file = join(data, '附件.txt');
  const db = new DatabaseSync(join(data, 'marina.db'));
  try { db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY); INSERT INTO sample VALUES(1)'); }
  finally { db.close(); }
  writeFileSync(file, '第一次');
  await run('start');
  const target = join(root, '导出 测试');
  await run('backup', target);
  assert.ok(existsSync(dirs.pidFile));
  writeFileSync(file, '第二次');
  const { stdout } = await run('restore', target);
  assert.equal(existsSync(dirs.pidFile), false);
  assert.equal(readFileSync(file, 'utf8'), '第一次');
  const old = stdout.match(/原来的数据保留在 (.*)，确认/)?.[1];
  assert.ok(old?.startsWith(data + '.before-restore-'));
  assert.equal(readFileSync(join(old, '附件.txt'), 'utf8'), '第二次');
  await run('start');
  assert.ok(existsSync(dirs.pidFile));
});
