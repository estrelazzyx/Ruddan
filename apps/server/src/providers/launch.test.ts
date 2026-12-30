import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { describe, it } from 'node:test';
import type { DriverShape, LaunchPlan, SecretSource } from './launch.ts';
import { buildLaunchPlan } from './launch.ts';
import { BASE_ENV_NAMES, buildChildEnv, findApprovalBypassArg, findSecretArg } from './policy.ts';
import type { ArgRule, ProbeResult } from './probe.ts';
import type { ProviderInstance } from './types.ts';

// security-allow(hardcoded-secret): 测试用的假密钥，用来证明它不会流进子进程
/** 服务进程碰巧带着的一个密钥。它绝不能流进实例没登记它的子进程。 */
const SECRET = 'sk-test-0123456789-server-secret';

const serverEnv: Record<string, string> = {
  PATH: '/usr/bin:/bin',
  HOME: '/Users/tester',
  TERM: 'xterm-256color',
  MARINA_TEST_API_KEY: SECRET,
  MARINA_TEST_OAUTH_TOKEN: 'tok-test-server-oauth',
  DB_PASSWORD: 'hunter2',
  SOME_RANDOM_VAR: 'not-a-secret-but-not-allowed-either',
};

const instance = (patch: Partial<ProviderInstance> = {}): ProviderInstance => ({
  id: 'inst-1',
  driverId: 'driver-a',
  label: '工作',
  program: null,
  dataDir: null,
  env: {},
  args: [],
  secretNames: [],
  maxConcurrentTurns: 1,
  createdAt: 0,
  updatedAt: 0,
  ...patch,
});

const terminal: DriverShape = { output: 'terminal', acceptsStdinConfig: false };
const stdinDriver: DriverShape = { output: 'structured', acceptsStdinConfig: true };

const memorySecrets = (values: Record<string, string>): SecretSource => ({
  get: (name) => values[name] ?? null,
});

function planFor(
  patch: Partial<ProviderInstance> = {},
  options: { driver?: DriverShape; secrets?: Record<string, string>; probe?: ProbeResult | null; rules?: ArgRule[] } = {},
): LaunchPlan {
  return buildLaunchPlan({
    instance: instance(patch),
    driver: options.driver ?? terminal,
    binary: '/opt/agents/agent',
    cwd: '/tmp/project',
    serverEnv,
    secrets: memorySecrets(options.secrets ?? {}),
    probe: options.probe ?? null,
    argRules: options.rules,
  });
}

/** 真的起一个子进程，让它把自己的环境变量打出来。 */
const printEnv = (env: Record<string, string>): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile('/usr/bin/env', [], { env, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });

describe('启动计划：环境变量策略与密钥通道（FR-PRV-03、14、16）', () => {
  it('子进程只继承白名单变量：服务进程里的凭据一个都不流进去', () => {
    const { env } = planFor();
    assert.equal(env.PATH, '/usr/bin:/bin');
    assert.equal(env.HOME, '/Users/tester');
    for (const name of ['MARINA_TEST_API_KEY', 'MARINA_TEST_OAUTH_TOKEN', 'DB_PASSWORD', 'SOME_RANDOM_VAR']) {
      assert.equal(env[name], undefined, `${name} 不该流进子进程`);
    }
    assert.equal(
      Object.keys(env).every((name) => BASE_ENV_NAMES.includes(name)),
      true,
      '除了白名单不应该有别的变量',
    );
    assert.equal(JSON.stringify(env).includes(SECRET), false);
    assert.equal(JSON.stringify(env).includes('hunter2'), false);
  });

  it('实例显式配置的变量会传进去，并且优先于服务进程里的同名变量', () => {
    const { env } = planFor({ env: { PATH: '/custom/bin', FOO_BASE_URL: 'https://example.invalid' } });
    assert.equal(env.PATH, '/custom/bin');
    assert.equal(env.FOO_BASE_URL, 'https://example.invalid');
    assert.equal(env.HOME, '/Users/tester');
  });

  it('真实起一个子进程：它的环境里没有服务进程的密钥', async () => {
    const output = await printEnv(planFor().env);
    assert.equal(output.includes(SECRET), false);
    assert.equal(output.includes('hunter2'), false);
    assert.equal(output.includes('tok-test-server-oauth'), false);
    assert.match(output, /HOME=\/Users\/tester/);
  });

  it('终端型驱动：登记过的密钥经环境变量交给官方程序，不进命令行（FR-PRV-16）', async () => {
    const plan = planFor({ secretNames: ['MARINA_TEST_API_KEY'] }, { secrets: { MARINA_TEST_API_KEY: SECRET } });
    assert.equal(plan.env.MARINA_TEST_API_KEY, SECRET);
    assert.equal(plan.stdinConfig, null);
    assert.equal(plan.command.join(' ').includes(SECRET), false);
    // 没登记的那个凭据照样不流进去。
    assert.equal(plan.env.DB_PASSWORD, undefined);

    const output = await printEnv(plan.env);
    assert.equal(output.includes(`MARINA_TEST_API_KEY=${SECRET}`), true);
    assert.equal(output.includes('hunter2'), false);
  });

  it('驱动声明能从标准输入读配置时：密钥只出现在 stdinConfig，环境变量和命令行里都没有（FR-PRV-16）', () => {
    const plan = planFor(
      { secretNames: ['MARINA_TEST_API_KEY', 'DB_PASSWORD'] },
      { driver: stdinDriver, secrets: { MARINA_TEST_API_KEY: SECRET, DB_PASSWORD: 'hunter2' } },
    );
    assert.deepEqual(plan.stdinConfig, { MARINA_TEST_API_KEY: SECRET, DB_PASSWORD: 'hunter2' });
    assert.equal(plan.env.MARINA_TEST_API_KEY, undefined);
    assert.equal(plan.env.DB_PASSWORD, undefined);
    assert.equal(JSON.stringify(plan.env).includes(SECRET), false);
    assert.equal(plan.command.join(' ').includes(SECRET), false);
    assert.equal(plan.command.join(' ').includes('hunter2'), false);
  });

  it('取不到密钥就拒绝启动，不降级成别的方式', () => {
    assert.throws(() => planFor({ secretNames: ['MISSING_KEY'] }), /取不到密钥“MISSING_KEY”/);
    assert.throws(
      () => planFor({ secretNames: ['EMPTY_KEY'] }, { secrets: { EMPTY_KEY: '' } }),
      /取不到密钥“EMPTY_KEY”/,
    );
  });

  it('密钥的值被贴进启动参数或普通环境变量时拒绝启动', () => {
    assert.throws(
      () =>
        planFor(
          { secretNames: ['MARINA_TEST_API_KEY'], args: ['--profile', SECRET] },
          { secrets: { MARINA_TEST_API_KEY: SECRET } },
        ),
      /出现在启动参数里/,
    );
    assert.throws(
      () =>
        planFor(
          { secretNames: ['MARINA_TEST_API_KEY'], env: { AGENT_PROFILE: `work-${SECRET}` } },
          { secrets: { MARINA_TEST_API_KEY: SECRET } },
        ),
      /直接配成了环境变量/,
    );
  });

  it('程序路径不是绝对路径时拒绝启动', () => {
    assert.throws(
      () =>
        buildLaunchPlan({
          instance: instance(),
          driver: terminal,
          binary: 'agent',
          cwd: '/tmp/project',
          serverEnv,
          secrets: memorySecrets({}),
          probe: null,
        }),
      /绝对路径/,
    );
  });

  it('按探测结果选参数：核实过、版本够的才加；没探测过就一个都不加（FR-PRV-14）', () => {
    const probe: ProbeResult = {
      binary: '/opt/agents/agent',
      versionRaw: 'agent 1.5.0',
      version: '1.5.0',
      supports: { '--flag-a': true, '--flag-b': true, '--flag-new': true, '--flag-unlisted': true },
      probedAt: 0,
    };
    const rules: ArgRule[] = [
      { flag: '--flag-a' },
      { flag: '--flag-b', minVersion: '2.0.0' },
      { flag: '--flag-new', minVersion: '1.5.0' },
      { flag: '--flag-unknown' },
    ];
    const plan = planFor({ args: ['--model', 'small'] }, { probe, rules });
    assert.deepEqual(plan.command, ['/opt/agents/agent', '--model', 'small', '--flag-a', '--flag-new']);
    assert.deepEqual(planFor({}, { rules }).command, ['/opt/agents/agent']);
    assert.equal(plan.probe, probe);
  });
});

describe('环境变量与参数的判定', () => {
  it('凭据样的参数能被认出来，名字相似但不是凭据的不受影响', () => {
    assert.equal(findSecretArg(['--model', 'x', '--api-key=abc']), 2);
    assert.equal(findSecretArg(['--api-key', 'abc']), 0);
    assert.equal(findSecretArg(['--auth-token', 'abc', '--model', 'x']), 0);
    assert.equal(findSecretArg(['--api-key-file', '/keys/agent.pub', '--max-tokens', '100', '--keybindings', 'vim']), -1);
    assert.equal(findSecretArg([]), -1);
  });

  it('跳过审批的参数能被认出来', () => {
    // security-allow(skip-permissions): 测试在断言这个参数会被认出来并拒绝
    assert.equal(findApprovalBypassArg(['--model', 'x', '--dangerously-skip-permissions']), 2);
    assert.equal(findApprovalBypassArg(['--yolo']), 0);
    assert.equal(findApprovalBypassArg(['--model', 'x', '--resume', 'abc']), -1);
  });

  it('凭据样的变量名能被认出来；以这类名字结尾的开关也算', () => {
    assert.throws(() => buildChildEnv({}, { CUSTOMER_API_KEY: 'x' }), /看起来是凭据/);
    assert.equal(buildChildEnv({ SSH_AUTH_SOCK: '/sock', TERM: 'xterm' }, {}).SSH_AUTH_SOCK, '/sock');
    assert.deepEqual(buildChildEnv({ PATH: '/bin', EXTRA: 'x' }, {}, ['PATH']), { PATH: '/bin' });
    assert.deepEqual(buildChildEnv({ PATH: '' }, {}, ['PATH']), {}, '空值不传');
  });
});
