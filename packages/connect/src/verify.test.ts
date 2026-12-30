import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PROTOCOL_VERSION } from '@marina/contracts';
import { asDescriptor, codeOfProblem, DEFAULT_MAX_SKEW_MS, verifyDescriptor } from './verify.ts';

const NOW = 1_700_000_000_000;
const descriptor = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  environmentId: 'env-1',
  name: '工作用的 Mac',
  version: '0.0.1',
  protocol: PROTOCOL_VERSION,
  now: NOW,
  ...patch,
});

describe('环境核实：先确认对方是谁，再发凭据（FR-SEC-07）', () => {
  it('对得上就通过，并报出两端时钟差（对方减本机）', () => {
    const ok = verifyDescriptor(descriptor({ now: NOW + 30_000 }), { expectedEnvironmentId: 'env-1', helloEnvironmentId: 'env-1', now: () => NOW });
    assert.equal(ok.ok, true);
    assert.ok(ok.ok);
    assert.equal(ok.skewMs, 30_000);
    assert.deepEqual(ok.descriptor, { environmentId: 'env-1', name: '工作用的 Mac', version: '0.0.1', protocol: 1, now: NOW + 30_000 });
    // 第一次配对还没有预期：只核形状与版本。
    assert.equal(verifyDescriptor(descriptor(), { now: () => NOW }).ok, true);
  });

  it('不是预期的环境：不通过，一个字节的凭据都不该发', () => {
    const wrong = verifyDescriptor(descriptor(), { expectedEnvironmentId: 'env-home', now: () => NOW });
    assert.equal(wrong.ok, false);
    assert.ok(!wrong.ok);
    assert.equal(wrong.problem, 'wrong_environment');
    assert.match(wrong.message, /要连 env-home，对方是 env-1「工作用的 Mac」/);
    assert.match(wrong.fix, /地址|路由/);
  });

  it('hello 与 env.describe 自报的不是同一个环境：按「不是预期的环境」处理', () => {
    const mismatch = verifyDescriptor(descriptor(), { helloEnvironmentId: 'env-other', now: () => NOW });
    assert.equal(mismatch.ok, false);
    assert.ok(!mismatch.ok);
    assert.equal(mismatch.problem, 'hello_mismatch');
    assert.equal(codeOfProblem(mismatch.problem), 'wrong_environment');
  });

  it('线协议版本对不上：不通过', () => {
    const old = verifyDescriptor(descriptor({ protocol: PROTOCOL_VERSION + 1 }), { now: () => NOW });
    assert.equal(old.ok, false);
    assert.ok(!old.ok);
    assert.equal(old.problem, 'protocol_mismatch');
    assert.match(old.message, new RegExp(`第 ${PROTOCOL_VERSION + 1} 版`));
  });

  it('时钟差得不多就报出来由调用方校准；差得多就不通过，并说该修什么（FR-OPS-09）', () => {
    const small = verifyDescriptor(descriptor({ now: NOW - 90_000 }), { now: () => NOW });
    assert.equal(small.ok, true);
    assert.ok(small.ok);
    assert.equal(small.skewMs, -90_000);
    const large = verifyDescriptor(descriptor({ now: NOW + DEFAULT_MAX_SKEW_MS + 1 }), { now: () => NOW });
    assert.equal(large.ok, false);
    assert.ok(!large.ok);
    assert.equal(large.problem, 'clock_skew');
    assert.match(large.message, /快了 5 分钟（上限 5 分钟）/);
    assert.match(large.fix, /自动对时/);
    assert.equal(codeOfProblem(large.problem), 'clock_skew');
    // 上限可以调。
    assert.equal(verifyDescriptor(descriptor({ now: NOW + 10 * 60_000 }), { now: () => NOW, maxSkewMs: 20 * 60_000 }).ok, true);
  });

  it('形状不对就当没收到：不猜、不把对方原样的对象往下传', () => {
    for (const bad of [null, 'env-1', [], descriptor({ environmentId: '' }), descriptor({ protocol: 0 }), descriptor({ now: 'x' }), descriptor({ now: Number.NaN })]) {
      const result = verifyDescriptor(bad, { now: () => NOW });
      assert.equal(result.ok, false);
      assert.ok(!result.ok);
      assert.equal(result.problem, 'malformed');
      assert.equal(codeOfProblem(result.problem), 'bad_descriptor');
      assert.equal(asDescriptor(bad), null);
    }
    assert.deepEqual(asDescriptor({ environmentId: 'e', protocol: 1, now: 5 }), { environmentId: 'e', name: '', version: '', protocol: 1, now: 5 });
  });
});
