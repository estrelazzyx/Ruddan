import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { Db } from '../db.ts';
import { ProviderInstances, registeredAgentPrograms } from './instances.ts';
import type { NewProviderInstance } from './types.ts';

// 实例记下自己运行哪个程序。用处：注册表装好的智能体与包管理器的命令要知道启动谁；
// 终端宿主据此判断“用户终端里的前台进程是不是智能体的程序”（第 23 节给 A9 的请求），名单不写死任何厂商名（DP-3）。

/** 这一列加上之前，表是这么建的。老数据库打开时要能自动补上。 */
const OLD_SCHEMA = `CREATE TABLE provider_instances (
    id TEXT PRIMARY KEY,
    driver_id TEXT NOT NULL,
    label TEXT NOT NULL,
    data_dir TEXT,
    env TEXT NOT NULL,
    args TEXT NOT NULL,
    secret_names TEXT NOT NULL,
    max_concurrent_turns INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`;

const base: NewProviderInstance = {
  driverId: 'acp',
  label: '',
  dataDir: null,
  env: {},
  args: [],
  secretNames: [],
  maxConcurrentTurns: 1,
};

function setup(t: TestContext): { dir: string; db: Db; instances: ProviderInstances } {
  const dir = mkdtempSync(join(tmpdir(), 'marina-programs-'));
  const db = new Db(join(dir, 'marina.db'));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, instances: new ProviderInstances({ db }) };
}

describe('实例记下自己运行哪个程序', () => {
  it('不写就是 null；写了会去掉首尾空白；空白字符串当作没写', (t) => {
    const { instances } = setup(t);
    assert.equal(instances.create(base).program, null);
    assert.equal(instances.create({ ...base, program: '  npx  ' }).program, 'npx');
    assert.equal(instances.create({ ...base, program: '/opt/agents/bin/tool-a' }).program, '/opt/agents/bin/tool-a');
    assert.equal(instances.create({ ...base, program: '   ' }).program, null);
    assert.equal(instances.create({ ...base, program: null }).program, null);
  });

  it('校验：必须是字符串，不能有换行或 NUL，不能超过 1024 个字符', (t) => {
    const { instances } = setup(t);
    assert.throws(() => instances.create({ ...base, program: 42 as unknown as string }), /程序必须是字符串/);
    assert.throws(() => instances.create({ ...base, program: 'npx\nrm -rf' }), /程序名不合法/);
    assert.throws(() => instances.create({ ...base, program: `npx\0x` }), /程序名不合法/);
    assert.throws(() => instances.create({ ...base, program: 'x'.repeat(1025) }), /程序名不合法/);
    assert.equal(instances.create({ ...base, program: 'x'.repeat(1024) }).program?.length, 1024);
    assert.equal(instances.list().length, 1, '不合法的那几个都没有登记进去，只有最后这个有效的在');
  });

  it('改别的设置时不动程序；把程序清掉要显式传 null', (t) => {
    const { instances } = setup(t);
    const created = instances.create({ ...base, program: 'npx' });
    assert.equal(instances.update(created.id, { label: '改名' })?.program, 'npx');
    assert.equal(instances.update(created.id, { program: '/opt/tool-b' })?.program, '/opt/tool-b');
    assert.equal(instances.update(created.id, { program: '  ' })?.program, null, '空白字符串等同于清掉');
    assert.equal(instances.update(created.id, { program: 'npx' })?.program, 'npx');
    assert.equal(instances.update(created.id, { program: null })?.program, null);
    assert.throws(() => instances.update(created.id, { program: 'a\nb' }), /程序名不合法/);
    assert.equal(instances.get(created.id)?.program, null, '被拒的修改不生效');
  });

  it('老数据库（建表时还没有这一列）打开后自动补上，原有实例的程序是 null，并且能改', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'marina-programs-old-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'marina.db');

    const old = new Db(path);
    old.ensureSchema('providers', [OLD_SCHEMA]);
    old.raw
      .prepare(
        'INSERT INTO provider_instances (id, driver_id, label, data_dir, env, args, secret_names, max_concurrent_turns, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('old-1', 'driver-a', '旧实例', null, '{}', '[]', '[]', 1, 1, 1);
    old.close();

    const reopened = new Db(path);
    t.after(() => reopened.close());
    const instances = new ProviderInstances({ db: reopened });
    assert.equal(instances.get('old-1')?.program, null);
    assert.equal(instances.update('old-1', { program: 'npx' })?.program, 'npx');
    assert.equal(instances.create({ ...base, program: 'uvx' }).program, 'uvx');
    // 再开一次也不会重复加列（迁移只追加、按版本号跳过）。
    const again = new ProviderInstances({ db: reopened });
    assert.deepEqual(again.list().map((instance) => [instance.id, instance.program]), [
      ['old-1', 'npx'],
      [again.list()[1]?.id, 'uvx'],
    ]);
  });

  it('registeredAgentPrograms：程序名单取自登记过的实例，去重、排好序；没写程序的不列', (t) => {
    const { instances } = setup(t);
    assert.deepEqual(registeredAgentPrograms(instances), [], '一个都没有登记时是空数组');
    instances.create({ ...base, label: '没写程序' });
    assert.deepEqual(registeredAgentPrograms(instances), []);
    instances.create({ ...base, label: '甲', program: '/data/acp-agents/zeta/1.2.3/bin/zeta' });
    instances.create({ ...base, label: '乙', program: 'npx' });
    instances.create({ ...base, label: '丙', program: '/usr/local/bin/npx' });
    instances.create({ ...base, label: '丁', program: 'alpha' });
    assert.deepEqual(registeredAgentPrograms(instances), ['alpha', 'npx', 'zeta'], '只取最后一段名字，不写死任何厂商名（DP-3）');
  });
});
