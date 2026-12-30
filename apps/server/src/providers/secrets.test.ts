import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { Db } from '../db.ts';
import { ProviderInstances } from './instances.ts';
import { buildLaunchPlan, type DriverShape, type SecretSource } from './launch.ts';

// FR-SEC-13 有三句话。这里测前两句在这个模块里的落实：密钥在启动时注入子进程环境，不写入 .env 文件，也不落库；
// 系统凭据库经 SecretSource 接入。第三句（智能体索要密钥时用独立卡片、值不进对话历史）属于收件箱与界面，不在本模块。

// security-allow(hardcoded-secret): 测试用的假密钥，用来证明它不会被写进任何文件
const SECRET = 'sk-test-0123456789-launch-only-secret';
const ROTATED = 'sk-test-9876543210-rotated-secret';

const terminal: DriverShape = { output: 'terminal', acceptsStdinConfig: false };

const memorySecrets = (values: Record<string, string>): SecretSource => ({
  get: (name) => values[name] ?? null,
});

/** 真的起一个子进程，让它把自己的环境变量打出来。 */
const printEnv = (env: Record<string, string>): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile('/usr/bin/env', [], { env, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });

function setup(t: TestContext): { dir: string; db: Db; instances: ProviderInstances } {
  const dir = mkdtempSync(join(tmpdir(), 'marina-secrets-'));
  const db = new Db(join(dir, 'marina.db'));
  const instances = new ProviderInstances({ db });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, instances };
}

/** 数据库里每一张表的每一行。 */
function everythingStored(db: Db): string {
  const tables = db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return tables
    .map((table) => JSON.stringify(db.raw.prepare(`SELECT * FROM "${table.name}"`).all()))
    .join('\n');
}

describe('密钥只活在内存里（FR-SEC-13 前两句）', () => {
  it('FR-SEC-13：密钥在启动时才取出、注入子进程环境；数据目录里没有任何 .env 文件', async (t) => {
    const { dir, instances } = setup(t);
    const created = instances.create({
      driverId: 'driver-a',
      label: '工作',
      dataDir: null,
      env: {},
      args: [],
      secretNames: ['MARINA_TEST_API_KEY'],
      maxConcurrentTurns: 1,
    });

    const plan = buildLaunchPlan({
      instance: created,
      driver: terminal,
      binary: '/opt/agents/agent',
      cwd: dir,
      serverEnv: { PATH: '/usr/bin:/bin' },
      secrets: memorySecrets({ MARINA_TEST_API_KEY: SECRET }),
      probe: null,
    });
    assert.equal(plan.env.MARINA_TEST_API_KEY, SECRET);
    assert.equal(plan.command.join(' ').includes(SECRET), false, '密钥不进命令行（FR-PRV-16）');
    // 这个模块的工作目录就是数据目录。它一个文件都没写，更没有 .env。
    assert.deepEqual(
      readdirSync(dir).filter((name) => !name.startsWith('marina.db')),
      [],
      '除了数据库什么都没写',
    );

    const output = await printEnv(plan.env);
    assert.equal(output.includes(`MARINA_TEST_API_KEY=${SECRET}`), true, '子进程的环境里确实拿到了它');
  });

  it('FR-SEC-13：数据库里只有密钥的名字。实例表、其他表、WAL 里都找不到密钥的值', (t) => {
    const { db, instances } = setup(t);
    const created = instances.create({
      driverId: 'driver-a',
      label: '工作',
      dataDir: null,
      env: {},
      args: [],
      secretNames: ['MARINA_TEST_API_KEY', 'DB_PASSWORD'],
      maxConcurrentTurns: 1,
    });
    buildLaunchPlan({
      instance: created,
      driver: terminal,
      binary: '/opt/agents/agent',
      cwd: '/tmp/project',
      serverEnv: {},
      secrets: memorySecrets({ MARINA_TEST_API_KEY: SECRET, DB_PASSWORD: 'hunter2' }),
      probe: null,
    });
    const stored = everythingStored(db);
    assert.equal(stored.includes(SECRET), false);
    assert.equal(stored.includes('hunter2'), false);
    assert.deepEqual(instances.get(created.id)?.secretNames, ['MARINA_TEST_API_KEY', 'DB_PASSWORD'], '只存了名字');
  });

  it('FR-SEC-13：值换了，下一次启动就拿到新的——没有缓存，也没有可以过期的副本', (t) => {
    const { instances } = setup(t);
    const created = instances.create({
      driverId: 'driver-a',
      label: '工作',
      dataDir: null,
      env: {},
      args: [],
      secretNames: ['MARINA_TEST_API_KEY'],
      maxConcurrentTurns: 1,
    });
    const launch = (value: string): string | undefined =>
      buildLaunchPlan({
        instance: created,
        driver: terminal,
        binary: '/opt/agents/agent',
        cwd: '/tmp/project',
        serverEnv: {},
        secrets: memorySecrets({ MARINA_TEST_API_KEY: value }),
        probe: null,
      }).env.MARINA_TEST_API_KEY;
    assert.equal(launch(SECRET), SECRET);
    assert.equal(launch(ROTATED), ROTATED);
  });

  it('FR-SEC-13：取不到密钥就拒绝启动。不会退回去写一份配置文件，也不会留一个空值', (t) => {
    const { instances, db } = setup(t);
    const created = instances.create({
      driverId: 'driver-a',
      label: '工作',
      dataDir: null,
      env: {},
      args: [],
      secretNames: ['MARINA_TEST_API_KEY'],
      maxConcurrentTurns: 1,
    });
    assert.throws(
      () =>
        buildLaunchPlan({
          instance: created,
          driver: terminal,
          binary: '/opt/agents/agent',
          cwd: '/tmp/project',
          serverEnv: {},
          secrets: memorySecrets({}),
          probe: null,
        }),
      /取不到密钥“MARINA_TEST_API_KEY”/,
    );
    assert.equal(everythingStored(db).includes('MARINA_TEST_API_KEY='), false);
  });
});
