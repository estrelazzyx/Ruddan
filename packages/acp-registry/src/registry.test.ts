import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { RegistryError } from './errors.ts';
import { REGISTRY_URL } from './model.ts';
import { AcpRegistry } from './registry.ts';
import { toProviderSpec, type InstalledAgent } from './types.ts';
import {
  agentJson,
  body,
  fakeFetch,
  gzip,
  indexJson,
  openDb,
  publicLookup,
  stubPolicy,
  tar,
  type AgentJson,
  type TarEntryInput,
} from './test-support.ts';

const SOURCE = 'https://registry.example.invalid/registry.json';
const TTL_MS = 15 * 60_000;
const ARCHIVE_URL = agentJson('tool-a').distribution.binary['darwin-aarch64']?.archive ?? '';

/** 一个假的压缩包：一个可执行的“程序”、一个说明文件，按需再加别的。全程不会运行它。 */
function archiveFor(id: string, extra: TarEntryInput[] = []): Buffer {
  return gzip(
    tar([
      { name: 'bin', type: '5', mode: 0o755 },
      { name: `bin/${id}`, data: `#!/bin/sh\necho ${id}\n`, mode: 0o4755 },
      { name: 'README.md', data: `read me ${id}` },
      ...extra,
    ]),
  );
}

const shaOf = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

interface Harness {
  dir: string;
  agentsRoot: string;
  registry: AcpRegistry;
  routes: Map<string, () => Response>;
  calls: { url: string; init: RequestInit }[];
  admin: { enabled: boolean };
  clock: { now: number };
  setIndex(agents: AgentJson[]): void;
  /** 用同一份数据再建一个实例，相当于服务重启：数据库还在，内存里的确认凭据没有了。 */
  restart(): AcpRegistry;
}

function setup(t: TestContext, options: { agents?: AgentJson[]; platform?: { platform: string; arch: string } } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'marina-acp-registry-'));
  const db = openDb();
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const routes = new Map<string, () => Response>();
  const served = fakeFetch((url) => {
    const route = routes.get(url);
    return route === undefined ? new Response(null, { status: 404 }) : route();
  });
  const admin = { enabled: true };
  const clock = { now: 1_700_000_000_000 };
  const deps = {
    db,
    dataDir: dir,
    launchPolicy: stubPolicy,
    policy: { registryAgentsEnabled: () => admin.enabled },
    fetch: served.fetch,
    lookup: publicLookup,
    now: () => clock.now,
    platform: options.platform ?? { platform: 'darwin', arch: 'arm64' },
    limits: { download: { maxBytes: 1024 * 1024, timeoutMs: 3000 } },
  };
  const registry = new AcpRegistry(deps);
  const harness: Harness = {
    dir,
    agentsRoot: join(dir, 'acp-agents'),
    registry,
    routes,
    calls: served.calls,
    admin,
    clock,
    setIndex: (agents) => {
      registry.importIndex(indexJson(agents), { source: 'file', url: SOURCE });
    },
    restart: () => new AcpRegistry(deps),
  };
  if (options.agents !== undefined) harness.setIndex(options.agents);
  return harness;
}

/** 登记一条“能装”的条目：地址对得上，校验和就是这份内容的。 */
function publish(h: Harness, agent: AgentJson, archive: Buffer, platform = 'darwin-aarch64'): void {
  const target = agent.distribution.binary[platform];
  if (target === undefined) throw new Error(`条目没有 ${platform} 的二进制`);
  const checksummed: AgentJson = {
    ...agent,
    distribution: { ...agent.distribution, binary: { ...agent.distribution.binary, [platform]: { ...target, sha256: shaOf(archive) } } },
  };
  h.routes.set(target.archive, () => body(archive));
  h.setIndex([checksummed]);
}

/** 样板条目在本机的二进制目标。 */
function targetOf(agent: AgentJson) {
  const target = agent.distribution.binary['darwin-aarch64'];
  if (target === undefined) throw new Error('样板缺 darwin-aarch64');
  return target;
}

/** 走完预览与安装。目录里还没有这个智能体时，先登记一份能装的标准条目。 */
async function install(h: Harness, agentId = 'tool-a'): Promise<InstalledAgent> {
  if (h.registry.list().every((entry) => entry.agent.id !== agentId)) publish(h, agentJson(agentId), archiveFor(agentId));
  const outcome = await h.registry.install(agentId, { confirmToken: h.registry.previewInstall(agentId).confirmToken });
  assert.equal(outcome.status, 'installed');
  return outcome.agent;
}

function fails(fn: () => unknown, reason: string, pattern?: RegExp): RegistryError {
  // assert.throws 不返回错误对象，所以自己接。
  let thrown: unknown = undefined;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof RegistryError, `应当抛 RegistryError，实际是 ${thrown === undefined ? '没有抛' : String(thrown)}`);
  const error = thrown;
  assert.equal(error.reason, reason, error.message);
  if (pattern !== undefined) assert.match(error.message, pattern);
  return error;
}

async function failsWith(promise: Promise<unknown>, reason: string, pattern?: RegExp): Promise<RegistryError> {
  const error: unknown = await promise.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  assert.ok(error instanceof RegistryError, `应当抛 RegistryError，实际是 ${String(error)}`);
  assert.equal(error.reason, reason, error.message);
  if (pattern !== undefined) assert.match(error.message, pattern);
  return error;
}

/** 目录里有什么；目录还不存在时是空数组。 */
const entriesOf = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

async function waitUntil(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function listingOf(h: Harness, id: string) {
  const entry = h.registry.list().find((listing) => listing.agent.id === id);
  if (entry === undefined) throw new Error(`列表里没有 ${id}`);
  return entry;
}

describe('AcpRegistry：看目录（FR-PRV-09）', () => {
  it('还没有目录时列表为空、缓存信息为 null，也不建任何目录', (t) => {
    const h = setup(t);
    assert.deepEqual(h.registry.list(), []);
    assert.equal(h.registry.cacheInfo(), null);
    assert.deepEqual(h.registry.installed(), []);
    assert.equal(existsSync(h.agentsRoot), false);
  });

  it('导入目录后能列出来：本机的分发方式、有没有校验和、能不能装；可以按 id、名字、说明搜索', (t) => {
    const linuxTarget = agentJson('x').distribution.binary['linux-x86_64'];
    if (linuxTarget === undefined) throw new Error('样板缺 linux-x86_64');
    const h = setup(t, {
      agents: [
        agentJson('tool-a'),
        agentJson('only-linux', { name: 'Only Linux', description: 'runs somewhere else', distribution: { binary: { 'linux-x86_64': linuxTarget } } }),
        agentJson('pkg-only', { distribution: { binary: {}, npx: { package: 'some-agent@1.0.0' } } }),
        agentJson('no-hash', {
          distribution: { binary: { 'darwin-aarch64': { archive: 'https://downloads.example.com/no-hash.tar.gz', cmd: 'bin/no-hash' } } },
        }),
      ],
    });
    assert.equal(h.registry.cacheInfo()?.rejected.length, 0);

    const tool = listingOf(h, 'tool-a');
    assert.equal(tool.plan?.kind, 'binary');
    assert.equal(tool.installable, true);
    assert.equal(tool.reason, null);
    assert.equal(tool.checksumPublished, true);
    assert.equal(tool.installed, false);
    assert.equal(tool.enabled, false);

    const linux = listingOf(h, 'only-linux');
    assert.equal(linux.plan, null);
    assert.equal(linux.installable, false);
    assert.equal(linux.reason, 'unsupported_platform');

    const pkg = listingOf(h, 'pkg-only');
    assert.equal(pkg.plan?.kind, 'npx');
    assert.equal(pkg.installable, false, '包管理器分发 Ruddan 不代为安装');
    assert.equal(pkg.reason, 'unsupported_distribution');
    assert.equal(pkg.checksumPublished, null);

    const noHash = listingOf(h, 'no-hash');
    assert.equal(noHash.installable, false);
    assert.equal(noHash.reason, 'checksum_missing');
    assert.equal(noHash.checksumPublished, false);

    assert.deepEqual(h.registry.list('ONLY linux').map((entry) => entry.agent.id), ['only-linux']);
    assert.deepEqual(h.registry.list('runs somewhere').map((entry) => entry.agent.id), ['only-linux']);
    assert.deepEqual(h.registry.list('nothing matches'), []);
  });

  it('本机是 Windows on ARM 时：没有原生版本就算 x86_64 的', (t) => {
    const h = setup(t, {
      platform: { platform: 'win32', arch: 'arm64' },
      agents: [
        agentJson('tool-a', {
          distribution: { binary: { 'windows-x86_64': { archive: 'https://downloads.example.com/w.tar.gz', cmd: 'tool.exe', sha256: 'a'.repeat(64) } } },
        }),
      ],
    });
    const plan = listingOf(h, 'tool-a').plan;
    assert.equal(plan?.kind === 'binary' && plan.target, 'windows-x86_64');
  });

  it('导入不合法的目录被拒绝，原来那份保持不动', (t) => {
    const h = setup(t, { agents: [agentJson('tool-a')] });
    fails(() => h.registry.importIndex('not json', { source: 'file', url: SOURCE }), 'invalid_index');
    assert.deepEqual(h.registry.list().map((entry) => entry.agent.id), ['tool-a']);
  });

  it('被拒的条目列在缓存信息里，不进列表', (t) => {
    const bad = agentJson('bad');
    // security-allow(plain-http): 测试在构造一条该被拒绝的坏条目，不是在使用明文 HTTP
    bad.distribution.binary['darwin-aarch64'] = { archive: 'http://example.invalid/a.tar.gz', cmd: 'bin/a' };
    const h = setup(t, { agents: [bad, agentJson('tool-a')] });
    assert.deepEqual(h.registry.list().map((entry) => entry.agent.id), ['tool-a']);
    assert.equal(h.registry.cacheInfo()?.rejected[0]?.id, 'bad');
    fails(() => h.registry.previewInstall('bad'), 'not_found');
  });

  it('refresh 从注册表取目录：只请求配置的地址，不跟随跳转，失败时原来那份不动', async (t) => {
    const h = setup(t);
    h.routes.set(REGISTRY_URL, () => body(indexJson([agentJson('tool-a')])));
    const info = await h.registry.refresh();
    assert.equal(info.source, 'registry');
    assert.equal(info.url, REGISTRY_URL);
    assert.equal(info.version, '2026.01.01');
    assert.equal(h.calls[0]?.url, REGISTRY_URL);
    assert.equal(h.calls[0]?.init.redirect, 'manual');

    h.routes.set(REGISTRY_URL, () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.invalid/registry.json' } }));
    await failsWith(h.registry.refresh(), 'redirect_refused');
    assert.equal(h.registry.cacheInfo()?.version, '2026.01.01', '原来那份保持不动');
    assert.equal(h.calls.length, 2, '没有去请求跳转后的地址');
  });

  it('目录超过大小上限就停', async (t) => {
    const h = setup(t);
    h.routes.set(REGISTRY_URL, () => body(new Uint8Array(1024 * 1024 + 1)));
    await failsWith(h.registry.refresh(), 'too_large');
    assert.equal(h.registry.cacheInfo(), null);
  });
});

describe('AcpRegistry：管理员可以禁用（FR-PRV-15）', () => {
  it('禁用后：都不能装；预览、安装、刷新、启动、取命令一律拒绝，一次网络请求都不发；导入本地目录仍然可以', async (t) => {
    const h = setup(t);
    publish(h, agentJson('tool-a'), archiveFor('tool-a'));
    h.admin.enabled = false;

    assert.ok(h.registry.list().every((entry) => entry.installable === false && entry.reason === 'disabled_by_admin'));
    fails(() => h.registry.previewInstall('tool-a'), 'disabled_by_admin');
    await failsWith(h.registry.install('tool-a', { confirmToken: 'x' }), 'disabled_by_admin');
    await failsWith(h.registry.refresh(), 'disabled_by_admin');
    fails(() => h.registry.launchSpec('tool-a'), 'disabled_by_admin');
    fails(() => h.registry.packageRecipe('tool-a'), 'disabled_by_admin');
    assert.equal(h.calls.length, 0);
    assert.doesNotThrow(() => h.setIndex([agentJson('tool-a')]));

    h.admin.enabled = true;
    assert.equal(listingOf(h, 'tool-a').installable, true, '改动立即生效，不用重启');
  });

  it('已经装好的智能体：管理员禁用后同样启动不了', async (t) => {
    const h = setup(t);
    publish(h, agentJson('tool-a'), archiveFor('tool-a'));
    await install(h);
    h.admin.enabled = false;
    fails(() => h.registry.launchSpec('tool-a'), 'disabled_by_admin');
  });
});

describe('AcpRegistry：安装前先看清楚（FR-PRV-15）', () => {
  it('预览给出提示与确认凭据：写明是第三方代码、谁发布的、从哪里下载、怎么核对', (t) => {
    const h = setup(t);
    const archive = archiveFor('tool-a');
    publish(h, agentJson('tool-a'), archive);
    const preview = h.registry.previewInstall('tool-a');
    assert.equal(preview.sha256, shaOf(archive));
    assert.equal(preview.archive, ARCHIVE_URL);
    assert.equal(preview.cmd, 'bin/tool-a');
    assert.deepEqual(preview.args, ['--stdio']);
    assert.equal(preview.confirmToken, preview.notice.fingerprint);
    assert.match(preview.notice.zh.join(''), /第三方代码/);
    assert.match(preview.notice.en.join(' '), /third-party code/);
    assert.equal(preview.notice.facts.publisher, 'Example Publisher');
    assert.equal(preview.notice.facts.source, SOURCE);
    assert.equal(h.calls.length, 0, '预览不下载任何东西');
  });

  it('目录里没有这个智能体：not_found', (t) => {
    const h = setup(t, { agents: [agentJson('tool-a')] });
    fails(() => h.registry.previewInstall('nope'), 'not_found');
    fails(() => h.registry.packageRecipe('nope'), 'not_found');
  });

  it('没有公布校验和：checksum_missing', (t) => {
    const agent = agentJson('tool-a');
    agent.distribution.binary['darwin-aarch64'] = { archive: 'https://downloads.example.com/nh.tar.gz', cmd: 'bin/tool-a' };
    const h = setup(t, { agents: [agent] });
    fails(() => h.registry.previewInstall('tool-a'), 'checksum_missing', /不安装无法核对的第三方代码/);
  });

  it('只有包管理器的分发：unsupported_distribution，并指向 packageRecipe', (t) => {
    const h = setup(t, { agents: [agentJson('pkg-only', { distribution: { binary: {}, npx: { package: 'some-agent@1.0.0' } } })] });
    fails(() => h.registry.previewInstall('pkg-only'), 'unsupported_distribution', /packageRecipe/);
  });

  it('本机平台没有可用的分发：unsupported_platform', (t) => {
    const linuxTarget = agentJson('x').distribution.binary['linux-x86_64'];
    if (linuxTarget === undefined) throw new Error('样板缺 linux-x86_64');
    const h = setup(t, { agents: [agentJson('tool-a', { distribution: { binary: { 'linux-x86_64': linuxTarget } } })] });
    fails(() => h.registry.previewInstall('tool-a'), 'unsupported_platform');
    fails(() => h.registry.packageRecipe('tool-a'), 'unsupported_distribution');
  });
});

describe('AcpRegistry：安装要先确认（FR-PRV-15）', () => {
  it('没有凭据、错的凭据、过期的凭据都被拒，一次下载请求都不发', async (t) => {
    const h = setup(t);
    publish(h, agentJson('tool-a'), archiveFor('tool-a'));
    const { confirmToken } = h.registry.previewInstall('tool-a');

    await failsWith(h.registry.install('tool-a', { confirmToken: '' }), 'confirmation_required');
    await failsWith(h.registry.install('tool-a', { confirmToken: 'f'.repeat(64) }), 'confirmation_required');
    h.clock.now += TTL_MS + 1;
    await failsWith(h.registry.install('tool-a', { confirmToken }), 'confirmation_required', /重新确认/);
    assert.equal(h.calls.length, 0);
    assert.deepEqual(entriesOf(h.agentsRoot), []);

    h.clock.now -= TTL_MS + 1;
    const fresh = h.registry.previewInstall('tool-a').confirmToken;
    assert.equal((await h.registry.install('tool-a', { confirmToken: fresh })).status, 'installed');
  });

  it('安装这一步不会把过期的确认悄悄续期', async (t) => {
    const h = setup(t);
    publish(h, agentJson('tool-a'), archiveFor('tool-a'));
    const { confirmToken } = h.registry.previewInstall('tool-a');
    h.clock.now += TTL_MS + 1;
    await failsWith(h.registry.install('tool-a', { confirmToken }), 'confirmation_required');
    assert.equal(h.calls.length, 0);
  });

  it('凭据必须是这个实例发过的：服务重启后要重新预览', async (t) => {
    const h = setup(t);
    publish(h, agentJson('tool-a'), archiveFor('tool-a'));
    const { confirmToken } = h.registry.previewInstall('tool-a');
    const restarted = h.restart();
    assert.deepEqual(restarted.list().map((entry) => entry.agent.id), ['tool-a'], '目录还在');
    await failsWith(restarted.install('tool-a', { confirmToken }), 'confirmation_required');
    assert.equal(h.calls.length, 0);
    const fresh = restarted.previewInstall('tool-a').confirmToken;
    assert.equal((await restarted.install('tool-a', { confirmToken: fresh })).status, 'installed');
  });

  it('确认绑定内容：目录里的条目变了，旧凭据作废；重新预览、重新确认之后才能装', async (t) => {
    const h = setup(t);
    publish(h, agentJson('tool-a'), archiveFor('tool-a'));
    const stale = h.registry.previewInstall('tool-a').confirmToken;

    publish(h, agentJson('tool-a', { version: '1.3.0' }), archiveFor('tool-a', [{ name: 'NEW', data: 'new in 1.3.0' }]));
    await failsWith(h.registry.install('tool-a', { confirmToken: stale }), 'confirmation_required');
    assert.equal(h.calls.length, 0);

    const fresh = h.registry.previewInstall('tool-a');
    assert.equal(fresh.agent.version, '1.3.0');
    assert.equal((await h.registry.install('tool-a', { confirmToken: fresh.confirmToken })).agent.version, '1.3.0');
  });

  it('一份确认只能用一次', async (t) => {
    const h = setup(t);
    publish(h, agentJson('tool-a'), archiveFor('tool-a'));
    const { confirmToken } = h.registry.previewInstall('tool-a');
    await install(h);
    await failsWith(h.registry.install('tool-a', { confirmToken }), 'confirmation_required');
  });

  it('同一个智能体不能同时装两次', async (t) => {
    const h = setup(t);
    const archive = archiveFor('tool-a');
    publish(h, agentJson('tool-a'), archive);
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.routes.set(ARCHIVE_URL, () => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(archive.subarray(0, 16));
        await gate;
        controller.enqueue(archive.subarray(16));
        controller.close();
      },
    })));

    const first = h.registry.install('tool-a', { confirmToken: h.registry.previewInstall('tool-a').confirmToken });
    await waitUntil(() => h.calls.length === 1, '第一次安装开始下载');
    const second = h.registry.install('tool-a', { confirmToken: h.registry.previewInstall('tool-a').confirmToken });
    await failsWith(second, 'install_in_progress');
    release();
    assert.equal((await first).status, 'installed');
    assert.equal(h.calls.length, 1, '被拒的那一次没有下载');
  });
});

describe('AcpRegistry：安装', () => {
  it('FR-PRV-15 下载、核对 SHA-256、解压、登记：要运行的程序可执行，其余文件不带特殊位', async (t) => {
    const h = setup(t);
    const archive = archiveFor('tool-a');
    publish(h, agentJson('tool-a'), archive);
    const { confirmToken } = h.registry.previewInstall('tool-a');

    const outcome = await h.registry.install('tool-a', { confirmToken });
    assert.equal(outcome.status, 'installed');
    const record = outcome.agent;
    const program = join(h.agentsRoot, 'tool-a', '1.2.3', 'bin', 'tool-a');
    assert.deepEqual(record.command, [program, '--stdio']);
    assert.deepEqual(record.env, { TOOL_A_MODE: 'acp' });
    assert.equal(record.sha256, shaOf(archive));
    assert.equal(record.target, 'darwin-aarch64');
    assert.equal(record.enabled, true);
    assert.equal(record.installedAt, h.clock.now);
    assert.deepEqual(
      record.manifest.map((file) => [file.path, file.sha256, file.executable]),
      [
        ['bin/tool-a', shaOf('#!/bin/sh\necho tool-a\n'), true],
        ['README.md', shaOf('read me tool-a'), false],
      ],
    );

    assert.equal(readFileSync(program, 'utf8'), '#!/bin/sh\necho tool-a\n');
    assert.equal(statSync(program).mode & 0o7777, 0o755, '压缩包里的 setuid 位不保留');
    assert.equal(statSync(join(record.installDir, 'README.md')).mode & 0o7777, 0o644);
    assert.deepEqual(entriesOf(h.agentsRoot), ['tool-a'], '不留临时目录');
    assert.deepEqual(entriesOf(join(h.agentsRoot, 'tool-a')), ['1.2.3']);

    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]?.url, ARCHIVE_URL);
    assert.deepEqual(h.registry.installed().map((agent) => [agent.agentId, agent.version, agent.enabled]), [['tool-a', '1.2.3', true]]);
    const listing = listingOf(h, 'tool-a');
    assert.equal(listing.installed, true);
    assert.equal(listing.enabled, true);

    assert.deepEqual(h.registry.launchSpec('tool-a'), {
      source: 'registry',
      thirdParty: true,
      agentId: 'tool-a',
      name: 'tool-a',
      version: '1.2.3',
      command: [program, '--stdio'],
      env: { TOOL_A_MODE: 'acp' },
      sha256: shaOf(archive),
    });
  });

  it('收据放在安装目录里：脱离数据库也看得出它从哪来、核对过什么', async (t) => {
    const h = setup(t);
    const archive = archiveFor('tool-a');
    publish(h, agentJson('tool-a'), archive);
    const record = await install(h);
    assert.deepEqual(JSON.parse(readFileSync(join(record.installDir, 'marina-install.json'), 'utf8')), {
      agentId: 'tool-a',
      name: 'tool-a',
      version: '1.2.3',
      target: 'darwin-aarch64',
      sha256: shaOf(archive),
      archive: ARCHIVE_URL,
      installedAt: h.clock.now,
      files: 2,
    });
    assert.deepEqual(h.registry.verifyInstalled('tool-a'), { ok: true, changed: [], missing: [], added: [] }, '收据是 Ruddan 自己写的，不算改动');
  });

  it('校验和对不上：什么都不装，不留临时文件，也不写数据库', async (t) => {
    const h = setup(t);
    const agent = agentJson('tool-a');
    agent.distribution.binary['darwin-aarch64'] = { ...targetOf(agent), sha256: 'c'.repeat(64) };
    h.routes.set(ARCHIVE_URL, () => body(archiveFor('tool-a')));
    h.setIndex([agent]);
    await failsWith(h.registry.install('tool-a', { confirmToken: h.registry.previewInstall('tool-a').confirmToken }), 'checksum_mismatch', /没有安装任何东西/);
    assert.deepEqual(h.registry.installed(), []);
    assert.deepEqual(entriesOf(h.agentsRoot), []);
    assert.equal(listingOf(h, 'tool-a').installed, false);
  });

  it('换了版本，但校验和对不上：旧版本原样保留', async (t) => {
    const h = setup(t);
    const first = await install(h);
    const program = first.command[0];
    if (program === undefined) throw new Error('没有程序路径');

    const agent = agentJson('tool-a', { version: '1.3.0' });
    agent.distribution.binary['darwin-aarch64'] = { ...targetOf(agent), sha256: 'c'.repeat(64) };
    h.routes.set(ARCHIVE_URL, () => body(archiveFor('tool-a', [{ name: 'NEW', data: 'new' }])));
    h.setIndex([agent]);
    await failsWith(h.registry.install('tool-a', { confirmToken: h.registry.previewInstall('tool-a').confirmToken }), 'checksum_mismatch');

    assert.equal(h.registry.installed()[0]?.version, '1.2.3');
    assert.deepEqual(entriesOf(join(h.agentsRoot, 'tool-a')), ['1.2.3']);
    assert.equal(readFileSync(program, 'utf8'), '#!/bin/sh\necho tool-a\n');
  });

  it('压缩包不安全（里面有符号链接）：整包不要，什么都不留', async (t) => {
    const h = setup(t);
    publish(h, agentJson('tool-a'), archiveFor('tool-a', [{ name: 'bin/evil', type: '2', linkname: '/etc/passwd', mode: 0o755 }]));
    await failsWith(h.registry.install('tool-a', { confirmToken: h.registry.previewInstall('tool-a').confirmToken }), 'unsafe_entry', /类型 "2"/);
    assert.deepEqual(h.registry.installed(), []);
    assert.deepEqual(entriesOf(h.agentsRoot), []);
  });

  it('要运行的程序不在压缩包里：command_missing', async (t) => {
    const h = setup(t);
    publish(h, agentJson('tool-a'), archiveFor('other-name'));
    await failsWith(h.registry.install('tool-a', { confirmToken: h.registry.previewInstall('tool-a').confirmToken }), 'command_missing', /没有要运行的程序“bin\/tool-a”/);
    assert.deepEqual(h.registry.installed(), []);
  });

  it('同一个校验和已经装过：不再下载，直接返回 already-installed', async (t) => {
    const h = setup(t);
    const record = await install(h);
    assert.equal(h.calls.length, 1);
    const again = await h.registry.install('tool-a', { confirmToken: h.registry.previewInstall('tool-a').confirmToken });
    assert.equal(again.status, 'already-installed');
    assert.deepEqual(again.agent, record);
    assert.equal(h.calls.length, 1, '没有再下载');
  });

  it('换到新版本：旧版本的目录被清掉，只剩一条记录，并且是启用的', async (t) => {
    const h = setup(t);
    const old = await install(h);
    h.registry.setEnabled('tool-a', false);
    publish(h, agentJson('tool-a', { version: '1.3.0' }), archiveFor('tool-a', [{ name: 'NEW', data: 'new' }]));

    const outcome = await install(h);
    assert.equal(outcome.version, '1.3.0');
    assert.equal(outcome.enabled, true);
    assert.deepEqual(entriesOf(join(h.agentsRoot, 'tool-a')), ['1.3.0']);
    assert.equal(old.command[0] === undefined ? false : existsSync(old.command[0]), false, '旧版本的文件不在了');
    assert.deepEqual(h.registry.installed().map((agent) => agent.version), ['1.3.0']);
  });

  it('下载失败（404）：原因如实，不留东西', async (t) => {
    const h = setup(t);
    publish(h, agentJson('tool-a'), archiveFor('tool-a'));
    h.routes.delete(ARCHIVE_URL);
    await failsWith(h.registry.install('tool-a', { confirmToken: h.registry.previewInstall('tool-a').confirmToken }), 'http_error', /404/);
    assert.deepEqual(h.registry.installed(), []);
    assert.deepEqual(entriesOf(h.agentsRoot), []);
  });
});

describe('AcpRegistry：装好之后', () => {
  it('FR-PRV-15 停用后拒绝启动，但不删文件；重新启用又能用', async (t) => {
    const h = setup(t);
    const record = await install(h);
    const program = record.command[0];
    if (program === undefined) throw new Error('没有程序路径');

    assert.equal(h.registry.setEnabled('tool-a', false).enabled, false);
    assert.equal(listingOf(h, 'tool-a').enabled, false);
    assert.equal(listingOf(h, 'tool-a').installed, true);
    fails(() => h.registry.launchSpec('tool-a'), 'agent_disabled', /已被停用/);
    assert.equal(existsSync(program), true, '停用不删文件');
    assert.equal(record.enabled, true, '原来拿到的记录对象不被改动');

    assert.equal(h.registry.setEnabled('tool-a', true).enabled, true);
    assert.equal(h.registry.launchSpec('tool-a').command[0], program);
    fails(() => h.registry.setEnabled('nope', false), 'not_installed');
  });

  it('FR-PRV-15 remove：目录、记录一起删掉；之后再启动是 not_installed；不能借 id 删到外面', async (t) => {
    const h = setup(t);
    await install(h);
    assert.equal(h.registry.remove('tool-a'), true);
    assert.equal(existsSync(join(h.agentsRoot, 'tool-a')), false);
    assert.deepEqual(h.registry.installed(), []);
    fails(() => h.registry.launchSpec('tool-a'), 'not_installed');
    assert.equal(listingOf(h, 'tool-a').installed, false);
    assert.equal(h.registry.remove('tool-a'), false);
    fails(() => h.registry.remove('../escape'), 'not_found');
    assert.equal(existsSync(h.dir), true, '数据目录本身还在');
  });

  it('装好之后被改动：verifyInstalled 报出来；带 verify 的启动拒绝；多出来的文件、换成的链接都算', async (t) => {
    const h = setup(t);
    const record = await install(h, 'tool-a');
    const program = record.command[0];
    if (program === undefined) throw new Error('没有程序路径');
    assert.deepEqual(h.registry.verifyInstalled('tool-a'), { ok: true, changed: [], missing: [], added: [] });
    assert.doesNotThrow(() => h.registry.launchSpec('tool-a', { verify: true }));

    writeFileSync(join(record.installDir, 'README.md'), 'tampered');
    writeFileSync(join(record.installDir, 'sneaky.dylib'), 'x');
    const verification = h.registry.verifyInstalled('tool-a');
    assert.equal(verification.ok, false);
    assert.deepEqual(verification.changed, ['README.md']);
    assert.deepEqual(verification.added, ['sneaky.dylib']);
    fails(() => h.registry.launchSpec('tool-a', { verify: true }), 'integrity_failed', /改动 1 个、丢失 0 个、多出 1 个/);
    assert.equal(h.registry.launchSpec('tool-a').command[0], program, '不带 verify 时不核对内容：程序本身没动，照常给出');

    rmSync(program);
    symlinkSync('/bin/sh', program);
    assert.deepEqual(h.registry.verifyInstalled('tool-a').missing, [], '链接占着原来的位置，算改动不算丢失');
    assert.ok(h.registry.verifyInstalled('tool-a').changed.includes('bin/tool-a'));
    fails(() => h.registry.launchSpec('tool-a'), 'command_missing', /不在了/);
  });

  it('要运行的程序被删：启动被拒；重新安装能恢复，而且会重新下载', async (t) => {
    const h = setup(t);
    const record = await install(h);
    const program = record.command[0];
    if (program === undefined) throw new Error('没有程序路径');
    rmSync(program);
    assert.deepEqual(h.registry.verifyInstalled('tool-a').missing, ['bin/tool-a']);
    fails(() => h.registry.launchSpec('tool-a'), 'command_missing', /不在了/);

    const again = await h.registry.install('tool-a', { confirmToken: h.registry.previewInstall('tool-a').confirmToken });
    assert.equal(again.status, 'installed', '校验和没变但文件不在了：重新下载安装');
    assert.equal(h.calls.length, 2);
    assert.equal(h.registry.launchSpec('tool-a', { verify: true }).command[0], program);
    assert.equal(existsSync(join(record.installDir, 'README.md')), true, '同一次安装里的其他文件还在');
  });
});

describe('AcpRegistry：包管理器分发与提供方规格（FR-PRV-09）', () => {
  it('npx 与 uvx 的命令钉死版本；提示写明 Ruddan 没有核对、由包管理器与软件源负责', (t) => {
    const h = setup(t, {
      agents: [
        agentJson('pkg-only', { distribution: { binary: {}, npx: { package: '@example/x-acp@1.2.3', args: ['acp', '--stdio'], env: { X_HOME: '/tmp/x' } } } }),
        agentJson('uv-only', { distribution: { binary: {}, uvx: { package: 'x-agent==2.0.0' } } }),
        agentJson('tool-a'),
      ],
    });
    const { notice, ...recipe } = h.registry.packageRecipe('pkg-only');
    assert.deepEqual(recipe, {
      source: 'registry',
      thirdParty: true,
      agentId: 'pkg-only',
      name: 'pkg-only',
      version: '1.2.3',
      manager: 'npx',
      package: '@example/x-acp@1.2.3',
      command: ['npx', '--yes', '@example/x-acp@1.2.3', 'acp', '--stdio'],
      env: { X_HOME: '/tmp/x' },
    });
    assert.match(notice.zh.join(''), /第三方代码/);
    assert.match(notice.zh.join(''), /包管理器下载并运行（@example\/x-acp@1.2.3）/);
    assert.equal(notice.facts.distribution, 'npx');
    assert.equal(notice.facts.checksumPublished, false);

    assert.deepEqual(h.registry.packageRecipe('uv-only').command, ['uvx', 'x-agent==2.0.0']);
    // 既有二进制又有包的条目：照样给得出包管理器的命令
    assert.deepEqual(h.registry.packageRecipe('tool-a').command, ['npx', '--yes', '@example/tool-a-acp@1.2.3', 'acp']);
    assert.equal(h.calls.length, 0, '取命令不联网');
  });

  it('toProviderSpec：装好的智能体与包管理器的命令都变成“驱动为 acp”的规格，密钥登记为空', async (t) => {
    const h = setup(t);
    const record = await install(h);
    assert.deepEqual(toProviderSpec(h.registry.launchSpec('tool-a')), {
      driverId: 'acp',
      label: 'tool-a',
      program: record.command[0],
      args: ['--stdio'],
      env: { TOOL_A_MODE: 'acp' },
      dataDir: null,
      secretNames: [],
      maxConcurrentTurns: 1,
    });
    assert.deepEqual(toProviderSpec(h.registry.packageRecipe('tool-a')), {
      driverId: 'acp',
      label: 'tool-a',
      program: 'npx',
      args: ['--yes', '@example/tool-a-acp@1.2.3', 'acp'],
      env: {},
      dataDir: null,
      secretNames: [],
      maxConcurrentTurns: 1,
    });
  });
});
