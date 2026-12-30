import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planDistribution } from './distribution.ts';
import { parseRegistryIndex } from './model.ts';
import { installFingerprint, thirdPartyNotice } from './notice.ts';
import { agentJson, indexJson, stubPolicy, type AgentJson, type TargetJson } from './test-support.ts';

const SOURCE = 'https://registry.example.invalid/registry.json';

const baseTarget = (): TargetJson => {
  const target = agentJson().distribution.binary?.['darwin-aarch64'];
  if (target === undefined) throw new Error('样板缺 darwin-aarch64');
  return target;
};

/** 只改本机那个二进制目标的某几项。 */
const withTarget = (patch: Partial<TargetJson>): Partial<AgentJson> => ({
  distribution: { binary: { 'darwin-aarch64': { ...baseTarget(), ...patch } } },
});

function planOf(patch: Partial<AgentJson> = {}, target: 'darwin-aarch64' | null = 'darwin-aarch64') {
  const { index } = parseRegistryIndex(indexJson([agentJson('tool-a', patch)]), stubPolicy);
  const agent = index.agents[0];
  if (agent === undefined) throw new Error('条目被拒了');
  const plan = planDistribution(agent, target);
  if (plan === null) throw new Error('没有可用的分发方式');
  return { agent, plan };
}

describe('“这是第三方代码”的提示（FR-PRV-15）', () => {
  it('中英文都写明它是第三方代码，并说清楚 Ruddan 核对了什么、没核对什么', () => {
    const { agent, plan } = planOf();
    const notice = thirdPartyNotice(agent, plan, SOURCE);
    const zh = notice.zh.join('');
    const en = notice.en.join(' ');
    assert.match(zh, /第三方代码/);
    assert.match(zh, /不是 Ruddan 提供的/);
    assert.match(zh, /核对 SHA-256/);
    assert.match(zh, /不审查它的代码/);
    assert.match(zh, /以你当前的系统用户身份运行/);
    assert.match(zh, /停用或删除/);
    assert.match(en, /third-party code/);
    assert.match(en, /SHA-256/);
    assert.match(en, /does not review the code/);
    assert.equal(notice.zh.length, notice.en.length, '中英文一句对一句');
    assert.deepEqual(notice.facts, {
      name: 'tool-a',
      publisher: 'Example Publisher',
      license: 'MIT',
      website: 'https://example.invalid/tool',
      repository: 'https://example.invalid/tool/repo',
      source: SOURCE,
      distribution: 'binary',
      archive: plan.kind === 'binary' ? plan.archive : null,
      sha256: 'a'.repeat(64),
      checksumPublished: true,
    });
  });

  it('没有公布校验和时如实说：不会安装', () => {
    const { agent, plan } = planOf();
    if (plan.kind !== 'binary') throw new Error('应当是二进制分发');
    const notice = thirdPartyNotice(agent, { ...plan, sha256: null }, SOURCE);
    assert.match(notice.zh.join(''), /没有公布.*SHA-256.*不会安装/);
    assert.match(notice.en.join(' '), /will not install/);
    assert.equal(notice.facts.checksumPublished, false);
    assert.equal(notice.facts.sha256, null);
  });

  it('包管理器分发：写明由包管理器与软件源负责，Ruddan 没有核对内容', () => {
    const { agent, plan } = planOf({}, null);
    const notice = thirdPartyNotice(agent, plan, SOURCE);
    assert.match(notice.zh.join(''), /包管理器下载并运行（@example\/tool-a-acp@1.2.3）/);
    assert.match(notice.zh.join(''), /完整性由包管理器与软件源负责/);
    assert.equal(notice.facts.distribution, 'npx');
    assert.equal(notice.facts.archive, null);
  });

  it('确认凭据绑定内容：版本、地址、校验和、参数、环境变量、来源，任何一项变了就不一样', () => {
    const base = planOf();
    const fingerprint = installFingerprint(base.agent, base.plan, SOURCE);
    assert.equal(installFingerprint(base.agent, base.plan, SOURCE), fingerprint, '同样的内容算出同样的凭据');
    assert.match(fingerprint, /^[a-f0-9]{64}$/);

    const changed = [
      planOf({ version: '1.2.4' }),
      planOf({ id: 'tool-b' }),
      planOf(withTarget({ archive: 'https://downloads.example.com/other.tar.gz' })),
      planOf(withTarget({ sha256: 'b'.repeat(64) })),
      planOf(withTarget({ cmd: 'bin/other' })),
      planOf(withTarget({ args: ['--other'] })),
      planOf(withTarget({ env: { EXTRA: '1' } })),
    ];
    for (const variant of changed) {
      assert.notEqual(installFingerprint(variant.agent, variant.plan, SOURCE), fingerprint);
    }
    assert.notEqual(installFingerprint(base.agent, base.plan, 'https://elsewhere.example.invalid/registry.json'), fingerprint, '目录的来源也算在内');
  });

  it('环境变量的书写顺序不影响凭据', () => {
    const first = planOf(withTarget({ env: { A: '1', B: '2' } }));
    const second = planOf(withTarget({ env: { B: '2', A: '1' } }));
    assert.equal(installFingerprint(first.agent, first.plan, SOURCE), installFingerprint(second.agent, second.plan, SOURCE));
  });
});
