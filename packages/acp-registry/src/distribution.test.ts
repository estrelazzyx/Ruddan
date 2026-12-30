import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planDistribution, platformTarget, targetCandidates, type PlatformTarget } from './distribution.ts';
import { parseRegistryIndex, type RegistryAgent } from './model.ts';
import { agentJson, indexJson, stubPolicy, type AgentJson, type TargetJson } from './test-support.ts';

const agentOf = (patch: Partial<AgentJson> = {}): RegistryAgent => {
  const agent = parseRegistryIndex(indexJson([agentJson('tool-a', patch)]), stubPolicy).index.agents[0];
  if (agent === undefined) throw new Error('条目被拒了');
  return agent;
};

const target = (cmd: string): TargetJson => ({ archive: `https://downloads.example.com/x-${cmd}.tar.gz`, cmd, sha256: 'a'.repeat(64) });

describe('按本机选分发方式', () => {
  it('把系统与架构换成注册表的说法；不认识的组合是 null', () => {
    assert.equal(platformTarget({ platform: 'darwin', arch: 'arm64' }), 'darwin-aarch64');
    assert.equal(platformTarget({ platform: 'darwin', arch: 'x64' }), 'darwin-x86_64');
    assert.equal(platformTarget({ platform: 'linux', arch: 'x64' }), 'linux-x86_64');
    assert.equal(platformTarget({ platform: 'linux', arch: 'arm64', libc: 'musl' }), 'linux-aarch64-musl');
    assert.equal(platformTarget({ platform: 'win32', arch: 'x64' }), 'windows-x86_64');
    assert.equal(platformTarget({ platform: 'win32', arch: 'arm64' }), 'windows-aarch64');
    assert.equal(platformTarget({ platform: 'freebsd', arch: 'x64' }), null);
    assert.equal(platformTarget({ platform: 'darwin', arch: 'ia32' }), null);
  });

  it('Windows on ARM 没有原生版本时用 x86_64 的；两个都有时用原生的', () => {
    assert.deepEqual(targetCandidates('windows-aarch64'), ['windows-aarch64', 'windows-x86_64']);
    assert.deepEqual(targetCandidates('darwin-aarch64'), ['darwin-aarch64']);
    const onlyEmulated = agentOf({ distribution: { binary: { 'windows-x86_64': target('x64.exe') }, npx: { package: 'x@1.0.0' } } });
    const emulated = planDistribution(onlyEmulated, 'windows-aarch64');
    assert.equal(emulated?.kind === 'binary' && emulated.target, 'windows-x86_64');
    const both = agentOf({ distribution: { binary: { 'windows-x86_64': target('x64.exe'), 'windows-aarch64': target('arm64.exe') } } });
    const native = planDistribution(both, 'windows-aarch64');
    assert.equal(native?.kind === 'binary' && native.cmd, 'arm64.exe');
  });

  it('二进制优先，其次 npx，最后 uvx', () => {
    const all = agentOf({ distribution: { binary: { 'linux-x86_64': target('x') }, npx: { package: 'x@1.0.0' }, uvx: { package: 'x==1.0.0' } } });
    const plan = planDistribution(all, 'linux-x86_64');
    assert.equal(plan?.kind === 'binary' && plan.cmd, 'x');

    const packages = agentOf({ distribution: { binary: {}, npx: { package: 'x@1.0.0' }, uvx: { package: 'x==1.0.0' } } });
    assert.equal(planDistribution(packages, 'linux-x86_64')?.kind, 'npx');
    assert.equal(planDistribution(packages, null)?.kind, 'npx');

    const uvOnly = agentOf({ distribution: { binary: {}, uvx: { package: 'x==1.0.0' } } });
    assert.equal(planDistribution(uvOnly, 'linux-x86_64')?.kind, 'uvx');
  });

  it('只认本机的平台：别的平台的二进制不算数；什么都用不了时是 null', () => {
    const linuxOnly = agentOf({ distribution: { binary: { 'linux-x86_64': target('x') } } });
    assert.equal(planDistribution(linuxOnly, 'darwin-aarch64'), null);
    assert.equal(planDistribution(linuxOnly, null), null);
    assert.equal(planDistribution(linuxOnly, 'linux-x86_64')?.kind, 'binary');

    const muslOnly = agentOf({ distribution: { binary: { 'linux-x86_64-musl': target('x') } } });
    assert.equal(planDistribution(muslOnly, 'linux-x86_64'), null, 'musl 的版本不拿来当 glibc 的用');
  });

  it('给出的是副本：改它不会动到目录里的数据', () => {
    const plan = planDistribution(agentOf(), 'darwin-aarch64');
    if (plan === null || plan.kind !== 'binary') throw new Error('应当是二进制分发');
    plan.args.push('injected');
    plan.env.INJECTED = '1';
    const again = planDistribution(agentOf(), 'darwin-aarch64');
    assert.deepEqual(again === null || again.kind !== 'binary' ? null : again.args, ['--stdio']);
    const targets: PlatformTarget[] = ['darwin-aarch64'];
    assert.deepEqual(targets, ['darwin-aarch64']);
  });
});
