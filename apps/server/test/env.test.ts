import assert from 'node:assert/strict';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Db } from '../src/db.ts';
import { loadOrCreateEnvironment } from '../src/env.ts';
import { tempDir } from './helpers.ts';

describe('环境标识（FR-ENV-02）', () => {
  it('标识持久且唯一：同一个数据目录重启后不变，不同目录互不相同', () => {
    const first = tempDir('env');
    const second = tempDir('env');
    const a1 = loadOrCreateEnvironment(first);
    const a2 = loadOrCreateEnvironment(first);
    const b = loadOrCreateEnvironment(second);
    assert.equal(a1.id, a2.id);
    assert.notEqual(a1.id, b.id);
    assert.match(a1.id, /^[0-9a-f-]{36}$/);
    assert.ok(a1.name.length > 0);
  });

  it('标识文件仅本人可读写', () => {
    const dir = tempDir('env-mode');
    const identity = loadOrCreateEnvironment(dir);
    const mode = statSync(join(dir, 'environment.json')).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'environment.json'), 'utf8')), identity);
  });

  it('标识文件损坏时重新生成，不影响启动', () => {
    const dir = tempDir('env-corrupt');
    const first = loadOrCreateEnvironment(dir);
    writeFileSync(join(dir, 'environment.json'), '{ 这不是合法的 JSON');
    const second = loadOrCreateEnvironment(dir);
    assert.notEqual(first.id, second.id);
    assert.equal(second.id, loadOrCreateEnvironment(dir).id, '重新生成后又是稳定的');
  });

  it('标识文件读不出来时直接报错，不会把好的标识覆盖成一个新的', () => {
    if (process.getuid?.() === 0) return; // root 读什么都不会失败，这条测不了
    const dir = tempDir('env-unreadable');
    const first = loadOrCreateEnvironment(dir);
    const file = join(dir, 'environment.json');
    chmodSync(file, 0o000);
    try {
      assert.throws(() => loadOrCreateEnvironment(dir));
      chmodSync(file, 0o600);
      assert.equal(loadOrCreateEnvironment(dir).id, first.id, '权限恢复后标识还是原来那个');
    } finally {
      chmodSync(file, 0o600);
    }
  });
});

describe('Db：迁移与模块自管的表', () => {
  it('迁移可以重复执行，已经迁移过的版本不会再跑一遍', () => {
    const dir = tempDir('db');
    const path = join(dir, 'marina.db');
    const first = new Db(path);
    first.migrate();
    const version = (first.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    assert.ok(version >= 1);
    first.close();
    const second = new Db(path);
    second.migrate();
    assert.equal((second.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, version);
    second.close();
  });

  it('ensureSchema 按模块记录版本，只往后追加', () => {
    const dir = tempDir('db-schema');
    const path = join(dir, 'marina.db');
    const first = new Db(path);
    first.ensureSchema('demo', ['CREATE TABLE demo_a (id TEXT PRIMARY KEY, name TEXT)']);
    first.transaction(() => first.raw.prepare('INSERT INTO demo_a (id, name) VALUES (?, ?)').run('1', '甲'));
    first.close();

    const second = new Db(path);
    second.ensureSchema('demo', [
      'CREATE TABLE demo_a (id TEXT PRIMARY KEY, name TEXT)',
      'ALTER TABLE demo_a ADD COLUMN age INTEGER NOT NULL DEFAULT 0',
    ]);
    const rows = second.raw.prepare('SELECT * FROM demo_a').all();
    assert.deepEqual(rows.map((row) => ({ ...row })), [{ id: '1', name: '甲', age: 0 }], '第一条迁移没有重跑，数据还在');
    second.ensureSchema('demo', [
      'CREATE TABLE demo_a (id TEXT PRIMARY KEY, name TEXT)',
      'ALTER TABLE demo_a ADD COLUMN age INTEGER NOT NULL DEFAULT 0',
    ]);
    second.ensureSchema('other', ['CREATE TABLE other_a (id TEXT PRIMARY KEY)']);
    second.close();
  });

  it('不允许嵌套事务', () => {
    const dir = tempDir('db-nested');
    const db = new Db(join(dir, 'marina.db'));
    assert.throws(() =>
      db.transaction(() => {
        db.transaction(() => undefined);
      }),
    );
    db.close();
  });

  it('用通用工具能直接打开：库文件就是普通的 SQLite 文件（FR-ENV-06 的前提）', () => {
    const dir = tempDir('db-generic');
    const path = join(dir, 'marina.db');
    const db = new Db(path);
    db.migrate();
    db.close();
    const generic = new DatabaseSync(path, { readOnly: true });
    const tables = (generic.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(
      (row) => row.name,
    );
    assert.ok(tables.includes('threads') && tables.includes('events') && tables.includes('inbox_items'));
    generic.close();
  });
});
