import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REGISTRY_URL, RegistryError, type FetchLike, type SchemaDb } from '@marina/acp-registry';
import {
  agentJson,
  body,
  fakeFetch,
  gzip,
  indexJson,
  publicLookup,
  tar,
  type AgentJson,
} from '../../../../packages/acp-registry/src/test-support.ts';
import { Db } from '../db.ts';
import { createAcpRegistry, registerAgentProvider, resolveAgentProgram } from './acp-registry.ts';
import { ProviderInstances, registeredAgentPrograms } from './instances.ts';
import { buildLaunchPlan } from './launch.ts';
import { BASE_ENV_NAMES } from './policy.ts';
import type { NewProviderInstance } from './types.ts';

/**
 * 注册表与提供方实例的集成：用的是服务端真实的 `Db`、真实的 `ProviderInstances`、真实的启动计划与启动策略。
 * 注册表包自己的测试用的是策略的桩；这里证明它和真规则、真数据库对得上。全程不联网、不启动任何智能体。
 */

const INDEX_URL = 'https://registry.example.invalid/registry.json';

/** 一个假的压缩包。全程不会运行它。 */
const archiveFor = (id: string): Buffer =>
  gzip(tar([{ name: 'bin', type: '5', mode: 0o755 }, { name: `bin/${id}`, data: `#!/bin/sh\necho ${id}\n`, mode: 0o755 }, { name: 'README.md', data: 'read me' }]));

const shaOf = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

interface Harness {
  dir: string;
  db: Db;
  instances: ProviderInstances;
  registry: AcpRegistryLike;
  routes: Map<string, () => Response>;
  calls: { url: string; init: RequestInit }[];
}

type AcpRegistryLike = ReturnType<typeof createAcpRegistry>;

function registryOver(db: Db, dir: string, fetcher: FetchLike): AcpRegistryLike {
  return createAcpRegistry({
    db,
    dataDir: dir,
    policy: { registryAgentsEnabled: () => true },
    fetch: fetcher,
    lookup: publicLookup,
    platform: { platform: 'darwin', arch: 'arm64' },
    limits: { download: { maxBytes: 1024 * 1024, timeoutMs: 3000 } },
  });
}

function setup(t: TestContext): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'marina-acp-seam-'));
  // 服务端真实的 Db 满足注册表对数据库的要求：这一行赋值能编译，就说明结构对得上。
  const db: SchemaDb = new Db(join(dir, 'marina.db'));
  const serverDb = db as Db;
  const routes = new Map<string, () => Response>();
  const served = fakeFetch((url) => {
    const route = routes.get(url);
    return route === undefined ? new Response(null, { status: 404 }) : route();
  });
  t.after(() => {
    // 有的用例会自己关掉数据库再重开，所以这里允许它已经关了。
    try {
      serverDb.close();
    } catch {
      // 已经关了。
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    db: serverDb,
    instances: new ProviderInstances({ db: serverDb }),
    registry: registryOver(serverDb, dir, served.fetch),
    routes,
    calls: served.calls,
  };
}

const importAgents = (h: Harness, agents: AgentJson[]): void => {
  h.registry.importIndex(indexJson(agents), { source: 'file', url: INDEX_URL });
};

/** 登记一条“能装”的条目：地址对得上，校验和就是这份内容的。 */
function publish(h: Harness, archive: Buffer): void {
  const agent = agentJson('tool-a');
  const target = agent.distribution.binary['darwin-aarch64'];
  if (target === undefined) throw new Error('样板缺 darwin-aarch64');
  agent.distribution.binary['darwin-aarch64'] = { ...target, sha256: shaOf(archive) };
  h.routes.set(target.archive, () => body(archive));
  importAgents(h, [agent]);
}

/** 只改样板条目在本机那个二进制目标的某几项。 */
const withTarget = (patch: Partial<NonNullable<AgentJson['distribution']['binary'][string]>>): AgentJson => {
  const agent = agentJson('tool-a');
  agent.distribution.binary['darwin-aarch64'] = { ...agent.distribution.binary['darwin-aarch64'], ...patch } as NonNullable<
    AgentJson['distribution']['binary'][string]
  >;
  return agent;
};

const base: NewProviderInstance = {
  driverId: 'acp',
  label: '我的 ACP 命令',
  dataDir: null,
  env: {},
  args: ['acp', '--stdio'],
  secretNames: [],
  maxConcurrentTurns: 1,
};

describe('ACP 注册表与提供方实例的接缝（FR-PRV-09、15）', () => {
  it('服务端真实的 Db 与注册表的表并存；关掉数据库再打开，装好的智能体与登记的实例都还在', async (t) => {
    const h = setup(t);
    publish(h, archiveFor('tool-a'));
    const outcome = await h.registry.install('tool-a', { confirmToken: h.registry.previewInstall('tool-a').confirmToken });
    assert.equal(outcome.status, 'installed');
    const provider = registerAgentProvider({ instances: h.instances }, h.registry.launchSpec('tool-a'));

    const tables = h.db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'acp_registry_%' ORDER BY name")
      .all() as { name: string }[];
    assert.deepEqual(tables.map((table) => table.name), ['acp_registry_agents', 'acp_registry_cache']);
    assert.ok(outcome.agent.command[0]?.startsWith(join(h.dir, 'acp-agents', 'tool-a')), '程序装在数据目录下');

    h.db.close();
    const reopened = new Db(join(h.dir, 'marina.db'));
    const registry = registryOver(reopened, h.dir, () => Promise.reject(new Error('不联网')));
    assert.equal(registry.installed()[0]?.agentId, 'tool-a');
    assert.equal(registry.launchSpec('tool-a', { verify: true }).version, '1.2.3');
    const instance = new ProviderInstances({ db: reopened }).get(provider.id);
    assert.equal(instance?.driverId, 'acp');
    assert.deepEqual(instance?.args, ['--stdio']);
    assert.equal(instance?.program, provider.program, '程序也跟着实例落库了');
  });

  it('真实的启动策略对真实的注册表：2026-12-11 的快照（14 条，字段原样）一条都不被拒', (t) => {
    const h = setup(t);
    const snapshot = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../../../packages/acp-registry/test/fixtures/registry-snapshot-2026-12-11.json'),
      'utf8',
    );
    const info = h.registry.importIndex(snapshot, { source: 'registry', url: REGISTRY_URL });
    assert.deepEqual(info.rejected, []);
    assert.equal(info.version, '1.0.0');
    assert.equal(h.registry.list().length, 14);
  });

  it('真实的启动策略：条目借参数塞密钥、预填跳过审批的参数、环境变量像凭据，都会被拒', (t) => {
    const h = setup(t);
    // security-allow(hardcoded-secret): 测试用的假密钥，用来证明带着它的条目会被拒
    const secretArg = withTarget({ args: ['--api-key=abc123'] });
    // security-allow(skip-permissions): 测试在断言预填跳过审批的条目会被拒，不是在预填
    const bypass = [withTarget({ args: ['--yolo'] }), withTarget({ args: ['--dangerously-skip-permissions'] })];
    const credential = withTarget({ env: { TOOL_API_KEY: 'written-in-public' } });

    importAgents(h, [agentJson('good'), secretArg, ...bypass, credential]);
    const info = h.registry.cacheInfo();
    if (info === null) throw new Error('目录没有导入');
    assert.deepEqual(h.registry.list().map((entry) => entry.agent.id), ['good']);
    assert.equal(info.rejected.length, 4);
    assert.match(info.rejected[0]?.detail ?? '', /带着密钥/);
    assert.match(info.rejected[1]?.detail ?? '', /会跳过审批/);
    assert.match(info.rejected[2]?.detail ?? '', /会跳过审批/);
    assert.match(info.rejected[3]?.detail ?? '', /看起来是凭据/);
  });

  it('装好的注册表智能体登记成提供方实例，再组出交给 ACP 驱动的启动计划', async (t) => {
    const h = setup(t);
    publish(h, archiveFor('tool-a'));
    await h.registry.install('tool-a', { confirmToken: h.registry.previewInstall('tool-a').confirmToken });

    const provider = registerAgentProvider({ instances: h.instances }, h.registry.launchSpec('tool-a'));
    assert.equal(provider.driverId, 'acp');
    assert.equal(provider.label, 'tool-a');
    assert.deepEqual(provider.args, ['--stdio']);
    assert.deepEqual(provider.env, { TOOL_A_MODE: 'acp' });
    assert.deepEqual(provider.secretNames, []);
    assert.ok(provider.program !== null && provider.program.startsWith(join(h.dir, 'acp-agents', 'tool-a')), '装好的程序在数据目录里');
    assert.equal(provider.program, h.registry.installed()[0]?.command[0], '实例上记的程序就是装好的那个');

    const found = resolveAgentProgram(provider.program ?? '');
    assert.equal(found.status === 'found' && found.path, provider.program);
    assert.deepEqual(registeredAgentPrograms(h.instances), ['tool-a'], '程序名单取自登记过的实例');
    assert.deepEqual(resolveAgentProgram(join(h.dir, 'not-there')), { status: 'overrideInvalid', override: join(h.dir, 'not-there'), fallback: null });

    const plan = buildLaunchPlan({
      instance: provider,
      driver: { output: 'structured', acceptsStdinConfig: true },
      binary: provider.program ?? '',
      cwd: '/tmp/project',
      serverEnv: { PATH: '/usr/bin:/bin', HOME: '/Users/tester', SOME_API_KEY: 'server-secret' },
      secrets: { get: () => null },
      probe: null,
    });
    // 这就是要交给 ACP 驱动的 StartSessionInput：command 与 env。
    assert.deepEqual(plan.command, [provider.program, '--stdio']);
    assert.equal(plan.env.TOOL_A_MODE, 'acp');
    assert.equal(plan.env.SOME_API_KEY, undefined, '服务进程里的凭据不流进子进程（FR-PRV-03）');
    assert.ok(Object.keys(plan.env).every((name) => BASE_ENV_NAMES.includes(name) || name === 'TOOL_A_MODE'));
  });

  it('包管理器的命令：program 是 npx，去 PATH 上找；用户对它的路径覆盖照样生效', (t) => {
    const h = setup(t);
    importAgents(h, [agentJson('pkg-only', { distribution: { binary: {}, npx: { package: '@example/x-acp@1.0.0', args: ['acp'] } } })]);
    const provider = registerAgentProvider({ instances: h.instances }, h.registry.packageRecipe('pkg-only'));
    assert.equal(provider.program, 'npx');
    assert.deepEqual(provider.args, ['--yes', '@example/x-acp@1.0.0', 'acp']);
    assert.deepEqual(registeredAgentPrograms(h.instances), ['npx'], '包管理器的名字取 PATH 上的那一个');

    const binDir = join(h.dir, 'fake-bin');
    mkdirSync(binDir);
    writeFileSync(join(binDir, 'npx'), '#!/bin/sh\n');
    chmodSync(join(binDir, 'npx'), 0o755);
    assert.deepEqual(resolveAgentProgram(provider.program ?? '', { servicePath: '/nonexistent' }), { status: 'notInstalled' });
    const found = resolveAgentProgram(provider.program ?? '', { servicePath: binDir });
    assert.equal(found.status === 'found' && found.path, join(binDir, 'npx'));
    const overridden = resolveAgentProgram(provider.program ?? '', {
      servicePath: binDir,
      overrides: new Map([['npx', join(h.dir, 'elsewhere', 'npx')]]),
    });
    assert.equal(overridden.status, 'overrideInvalid', '覆盖的路径不是可执行文件：如实报告，不悄悄换回 PATH 上的');
  });

  it('FR-PRV-09：用户自定义的本地 ACP 命令就是一个驱动为 acp 的实例，与注册表来的走同一套校验', (t) => {
    const h = setup(t);
    const custom = h.instances.create(base);
    assert.deepEqual(h.instances.list('acp').map((instance) => instance.id), [custom.id]);
    assert.deepEqual(custom.args, ['acp', '--stdio']);

    // security-allow(hardcoded-secret): 测试在断言带着密钥的命令会被拒，不是在用真的密钥
    assert.throws(() => h.instances.create({ ...base, args: ['acp', '--token', 'abc'] }), /带着密钥/);
    // security-allow(skip-permissions): 测试在断言跳过审批的参数会被拒，不是在预填
    assert.throws(() => h.instances.create({ ...base, args: ['acp', '--dangerously-skip-permissions'] }), /跳过审批/);
    assert.throws(() => h.instances.create({ ...base, env: { SOME_API_KEY: 'x' } }), /看起来是凭据/);
  });

  it('出错时的原因仍是固定的字符串，调用方按它分支', async (t) => {
    const h = setup(t);
    let thrown: unknown = undefined;
    try {
      await h.registry.install('tool-a', { confirmToken: 'never-issued' });
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof RegistryError);
    assert.equal(thrown.reason, 'not_found');
  });
});
