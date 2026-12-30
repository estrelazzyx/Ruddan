import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { HostPlatform } from './distribution.ts';
import { MAX_INDEX_BYTES, parseRegistryIndex, REGISTRY_URL } from './model.ts';
import { AcpRegistry } from './registry.ts';
import { openDb, publicLookup, stubPolicy } from './test-support.ts';

/**
 * 对照真实注册表的快照：2026-12-11 23:58 取自 REGISTRY_URL（当时 47 条、78 KB），挑了 14 条有代表性的，
 * 字段原样、只裁剪条目数（怎么挑的见 README）。这不是手写的样本——解析器以后改了，以这份数据为准。
 */
const SNAPSHOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'registry-snapshot-2026-12-11.json');
const source = readFileSync(SNAPSHOT, 'utf8');

const listOn = (platform: HostPlatform) => {
  const registry = new AcpRegistry({
    db: openDb(),
    dataDir: join(dirname(fileURLToPath(import.meta.url)), '..', '..'),
    launchPolicy: stubPolicy,
    policy: { registryAgentsEnabled: () => true },
    lookup: publicLookup,
    platform,
  });
  registry.importIndex(source, { source: 'file', url: REGISTRY_URL });
  return registry.list();
};

const tallyOf = (listings: ReturnType<typeof listOn>): Record<string, number> => {
  const tally: Record<string, number> = {};
  for (const entry of listings) {
    const key = entry.installable ? 'installable' : (entry.reason ?? 'unknown');
    tally[key] = (tally[key] ?? 0) + 1;
  }
  return tally;
};

describe('对照真实注册表的快照（2026-12-11 取的，14 条，字段原样）', () => {
  const { index, rejected } = parseRegistryIndex(source, stubPolicy);

  it('FR-PRV-09：整份通过解析，一条都不被拒', () => {
    assert.ok(Buffer.byteLength(source) <= MAX_INDEX_BYTES);
    assert.equal(index.version, '1.0.0');
    assert.equal(index.agents.length, 14);
    assert.deepEqual(rejected, []);
  });

  it('快照里出现的写法都认得', () => {
    const agents = index.agents;
    const targets = agents.flatMap((agent) => Object.entries(agent.distribution.binary));
    assert.ok(targets.some(([platform]) => platform === 'linux-x86_64-musl'), 'musl 的目标');
    assert.ok(agents.some((agent) => /^\d{4}\.\d+\.\d+$/.test(agent.version)), '按日期写的版本号');

    // 真实目录里 Windows 的 cmd 用反斜杠（“.\\dist-package\\x.cmd”）：统一成正斜杠。
    const windows = targets.filter(([platform]) => platform.startsWith('windows-'));
    assert.ok(windows.length >= 3);
    assert.ok(windows.every(([, target]) => !target.cmd.includes('\\')));
    assert.ok(windows.some(([, target]) => target.cmd.includes('/') && target.cmd.endsWith('.cmd')));
    assert.ok(windows.some(([platform]) => platform === 'windows-aarch64'));

    assert.ok(targets.some(([, target]) => !target.cmd.includes('/')), 'cmd 只有文件名的写法');
    // 没公布校验和的目标如实是 null；公布了的都是 64 位小写十六进制。
    assert.ok(targets.some(([, target]) => target.sha256 === null));
    assert.ok(targets.filter(([, target]) => target.sha256 !== null).every(([, target]) => /^[a-f0-9]{64}$/.test(target.sha256 ?? '')));
    // 参数里的开关照收。
    assert.ok(targets.some(([, target]) => target.args.some((arg) => arg.startsWith('--'))), '参数里带开关的条目');
    assert.ok(targets.some(([, target]) => Object.keys(target.env).length > 0), '二进制带环境变量');

    assert.ok(agents.every((agent) => agent.icon !== null && agent.icon.startsWith('https://')));
    assert.ok(agents.every((agent) => agent.licenseUrl !== null && agent.licenseUrl.startsWith('https://')));
    assert.ok(agents.some((agent) => agent.website === null), '可选的网址没有就是 null');
    assert.ok(agents.some((agent) => agent.repository === null));
    assert.ok(agents.every((agent) => agent.authors.length >= 1 && agent.authors.length <= 3));

    const packages = agents.flatMap((agent) => [agent.distribution.npx, agent.distribution.uvx]).filter((pkg) => pkg !== null);
    assert.ok(packages.length >= 6);
    assert.ok(packages.every((pkg) => /(?:@|==)\d+\.\d+\.\d+/.test(pkg.package)), '包名都钉死了版本');
    assert.ok(packages.some((pkg) => pkg.args.length === 0), '只有包名、没有参数');
    assert.ok(packages.some((pkg) => Object.keys(pkg.env).length > 0), '包管理器分发带环境变量');
    assert.ok(agents.some((agent) => agent.distribution.uvx !== null));
    assert.ok(agents.some((agent) => Object.keys(agent.distribution.binary).length > 0 && agent.distribution.npx !== null), '既有二进制又有 npx');
  });

  it('在一台 Mac（arm64）上列出来：能装的都带着校验和；不能装的写明原因', () => {
    const listings = listOn({ platform: 'darwin', arch: 'arm64' });
    assert.equal(listings.length, 14);
    assert.deepEqual(tallyOf(listings), { unsupported_distribution: 6, installable: 5, checksum_missing: 3 });
    for (const entry of listings.filter((listing) => listing.installable)) {
      const plan = entry.plan;
      if (plan === null || plan.kind !== 'binary') throw new Error('能装的应当是二进制分发');
      assert.notEqual(plan.sha256, null);
      assert.equal(plan.target, 'darwin-aarch64');
    }
  });

  it('换一台机器，结论跟着变：没有校验和的、没有本机版本的、只有包管理器分发的，各说各的原因', () => {
    assert.deepEqual(tallyOf(listOn({ platform: 'linux', arch: 'x64' })), { unsupported_distribution: 6, installable: 5, checksum_missing: 3 });
    assert.deepEqual(tallyOf(listOn({ platform: 'win32', arch: 'arm64' })), { unsupported_distribution: 7, checksum_missing: 3, installable: 4 });
    // musl 上只有专门出的版本才算；别的当作用不了。
    assert.deepEqual(tallyOf(listOn({ platform: 'linux', arch: 'x64', libc: 'musl' })), {
      unsupported_distribution: 6,
      unsupported_platform: 5,
      installable: 3,
    });
    assert.deepEqual(tallyOf(listOn({ platform: 'freebsd', arch: 'x64' })), { unsupported_distribution: 7, unsupported_platform: 7 });
  });
});
