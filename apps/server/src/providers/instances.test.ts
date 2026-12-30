import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Db } from '../db.ts';
import { ProviderInstances } from './instances.ts';
import { TurnGate } from './turn-gate.ts';
import type { NewProviderInstance } from './types.ts';

const tempDir = (): string => mkdtempSync(join(tmpdir(), 'marina-instances-'));

const base: NewProviderInstance = {
  driverId: 'driver-a',
  label: '',
  dataDir: null,
  env: {},
  args: [],
  secretNames: [],
  maxConcurrentTurns: 2,
};

const instance = (patch: Partial<NewProviderInstance> = {}): NewProviderInstance => ({ ...base, ...patch });

const open = (dir: string): { db: Db; instances: ProviderInstances } => {
  const db = new Db(join(dir, 'marina.db'));
  return { db, instances: new ProviderInstances({ db }) };
};

describe('ProviderInstances：提供方实例（FR-PRV-03、10、16）', () => {
  it('实例落库；关掉数据库再打开还在', (t) => {
    const dir = tempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const first = open(dir);
    const personal = first.instances.create(instance({ label: '个人' }));
    const work = first.instances.create(instance({ label: '工作', dataDir: join(dir, 'work') }));
    first.db.close();

    const second = open(dir);
    t.after(() => second.db.close());
    const reloaded = second.instances.list('driver-a');
    assert.deepEqual(
      reloaded.map((entry) => entry.id),
      [personal.id, work.id],
    );
    assert.equal(reloaded[0]?.label, '个人');
    assert.equal(reloaded[1]?.dataDir, join(dir, 'work'));
    assert.equal(second.instances.list('other-driver').length, 0);
  });

  it('没填名字时用驱动标识当名字', (t) => {
    const { db, instances } = open(tempDir());
    t.after(() => db.close());
    assert.equal(instances.create(instance()).label, 'driver-a');
  });

  it('凭据不能直接配成环境变量（会原样落库），要登记为密钥（FR-PRV-16）', (t) => {
    const { db, instances } = open(tempDir());
    t.after(() => db.close());
    for (const name of ['FOO_API_KEY', 'ANTHROPIC_STYLE_TOKEN', 'DB_PASSWORD', 'GITHUB_STYLE_SECRET', 'CLIENT_SECRET']) {
      assert.throws(() => instances.create(instance({ env: { [name]: 'plain-text-value' } })), /看起来是凭据/);
    }
    // 不是凭据的配置照常可以设。
    const created = instances.create(instance({ env: { FOO_BASE_URL: 'https://example.invalid', FOO_MODEL: 'small' } }));
    assert.deepEqual(created.env, { FOO_BASE_URL: 'https://example.invalid', FOO_MODEL: 'small' });
    const withSecret = instances.create(instance({ secretNames: ['FOO_API_KEY'] }));
    assert.deepEqual(withSecret.secretNames, ['FOO_API_KEY']);
    // 数据库里只留下密钥的名字。
    const stored = db.raw.prepare('SELECT env, secret_names FROM provider_instances WHERE id = ?').get(withSecret.id) as {
      env: string;
      secret_names: string;
    };
    assert.equal(stored.env, '{}');
    assert.equal(stored.secret_names, '["FOO_API_KEY"]');
  });

  it('带密钥的启动参数被拒：值写在参数里，或者跟在下一个参数里，都算（FR-PRV-16）', (t) => {
    const { db, instances } = open(tempDir());
    t.after(() => db.close());
    for (const args of [['--api-key=abc123'], ['--api-key', 'abc123'], ['--token', 'abc123'], ['--auth-token=abc123']]) {
      assert.throws(() => instances.create(instance({ args })), /带着密钥/);
    }
    // 名字像但不以 key、token 结尾的参数不受影响。
    instances.create(instance({ args: ['--api-key-file', '/keys/agent.pub', '--max-tokens', '100', '--keybindings', 'vim'] }));
  });

  it('跳过审批的参数不能当实例的默认参数：新线程默认监督（FR-PRM-02）', (t) => {
    const { db, instances } = open(tempDir());
    t.after(() => db.close());
    // security-allow(skip-permissions): 测试在断言这些参数会被拒绝，不是在预填
    for (const arg of ['--dangerously-skip-permissions', '--yolo', '--full-auto']) {
      assert.throws(() => instances.create(instance({ args: ['--model', 'x', arg] })), /会跳过审批/);
    }
  });

  it('数据目录必须是绝对路径；并发回合上限必须不小于 1；名字与标识要合法', (t) => {
    const { db, instances } = open(tempDir());
    t.after(() => db.close());
    assert.throws(() => instances.create(instance({ dataDir: 'relative/dir' })), /绝对路径/);
    assert.throws(() => instances.create(instance({ maxConcurrentTurns: 0 })), /并发回合上限/);
    assert.throws(() => instances.create(instance({ maxConcurrentTurns: 1.5 })), /并发回合上限/);
    assert.throws(() => instances.create(instance({ driverId: '  ' })), /驱动标识/);
    assert.throws(() => instances.create(instance({ env: { 'bad-name': 'x' } })), /环境变量名不合法/);
    assert.throws(() => instances.create(instance({ secretNames: ['bad name'] })), /密钥名不合法/);
    assert.throws(() => instances.create(instance({ args: ['--model\nx'] })), /换行/);
  });

  it('两个实例不共享可变状态：改一个不影响另一个，并发计数各算各的（FR-PRV-03）', (t) => {
    const { db, instances } = open(tempDir());
    t.after(() => db.close());
    const personal = instances.create(instance({ label: '个人', maxConcurrentTurns: 1 }));
    const work = instances.create(instance({ label: '工作', maxConcurrentTurns: 1 }));

    instances.update(personal.id, {
      dataDir: '/data/personal',
      env: { FOO_BASE_URL: 'https://personal.invalid' },
      args: ['--model', 'small'],
      maxConcurrentTurns: 3,
    });
    const untouched = instances.get(work.id);
    assert.deepEqual(untouched, work);
    const changed = instances.get(personal.id);
    assert.equal(changed?.dataDir, '/data/personal');
    assert.deepEqual(changed?.env, { FOO_BASE_URL: 'https://personal.invalid' });
    assert.equal(changed?.maxConcurrentTurns, 3);

    // 闸门吃的是真实的实例记录：上限取自各自的设置。
    const gate = new TurnGate();
    const one = instances.get(personal.id);
    const another = instances.get(work.id);
    if (one === null || another === null) throw new Error('实例不见了');
    assert.deepEqual(gate.acquire(another, 'w1'), { granted: true });
    assert.equal(gate.acquire(another, 'w2').granted, false, '工作实例只允许一个回合');
    assert.equal(gate.acquire(one, 'p1').granted, true, '个人实例的额度不受工作实例影响');
    assert.equal(gate.status(one.id).active, 1);
    gate.release(another.id);
    assert.deepEqual(gate.settle(another), ['w2']);
  });

  it('改不存在的实例返回 null；删除后查不到', (t) => {
    const { db, instances } = open(tempDir());
    t.after(() => db.close());
    const created = instances.create(instance());
    assert.equal(instances.update('missing', { label: 'x' }), null);
    // security-allow(skip-permissions): 测试在断言这个参数会被拒绝
    assert.throws(() => instances.update(created.id, { args: ['--dangerously-skip-permissions'] }), /会跳过审批/);
    assert.equal(instances.delete(created.id), true);
    assert.equal(instances.delete(created.id), false);
    assert.equal(instances.get(created.id), null);
  });
});
