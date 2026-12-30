import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_MAX_SAMPLE_AGE_MS, classifyForeground } from './foreground.ts';

const NOW = 100_000;
const AT = NOW - 10;

describe('现在终端的前台是谁（FR-TRM-06）', () => {
  it('没有样本、没有领头进程，都如实说不知道', () => {
    assert.equal(classifyForeground({ sample: null, leaderPid: 10, kind: 'user', now: NOW }), 'unknown');
    assert.equal(classifyForeground({ sample: { pgid: 10, name: 'zsh', sampledAt: AT }, leaderPid: null, kind: 'user', now: NOW }), 'unknown');
  });

  it('样本太旧就不拿来下结论', () => {
    const sample = { pgid: 99, name: 'sleep', sampledAt: NOW - DEFAULT_MAX_SAMPLE_AGE_MS };
    assert.equal(classifyForeground({ sample, leaderPid: 10, kind: 'user', now: NOW }), 'other', '正好卡在时限上还算数');
    assert.equal(classifyForeground({ sample: { ...sample, sampledAt: sample.sampledAt - 1 }, leaderPid: 10, kind: 'user', now: NOW }), 'unknown');
    assert.equal(classifyForeground({ sample: { ...sample, sampledAt: AT }, leaderPid: 10, kind: 'user', now: NOW, maxAgeMs: 5 }), 'unknown');
  });

  it('用户终端：shell 自己在前台就是 shell', () => {
    assert.equal(classifyForeground({ sample: { pgid: 10, name: 'zsh', sampledAt: AT }, leaderPid: 10, kind: 'user', now: NOW }), 'shell');
  });

  it('用户终端：前台是名单里的程序就是智能体，别的程序算别的任务', () => {
    const agentPrograms = new Set(['my-agent']);
    const other = { leaderPid: 10, kind: 'user' as const, now: NOW, agentPrograms };
    assert.equal(classifyForeground({ ...other, sample: { pgid: 55, name: 'my-agent', sampledAt: AT } }), 'agent');
    assert.equal(classifyForeground({ ...other, sample: { pgid: 55, name: 'sleep', sampledAt: AT } }), 'other');
    assert.equal(classifyForeground({ ...other, sample: { pgid: 55, name: '?', sampledAt: AT } }), 'other', '程序名查不到就不猜');
  });

  it('哪些程序算智能体由调用方给，这里不内置任何一家厂商的名字（DP-3）', () => {
    const sample = { pgid: 55, name: 'claude', sampledAt: AT };
    assert.equal(classifyForeground({ sample, leaderPid: 10, kind: 'user', now: NOW }), 'other', '没给名单');
    assert.equal(classifyForeground({ sample, leaderPid: 10, kind: 'user', now: NOW, agentPrograms: new Set() }), 'other', '名单是空的');
  });

  it('智能体终端：领头的那个程序自己就是智能体；别的进程占了前台算别的任务', () => {
    const agent = { leaderPid: 30, kind: 'agent' as const, now: NOW, agentPrograms: new Set(['sleep']) };
    assert.equal(classifyForeground({ ...agent, sample: { pgid: 30, name: 'agent', sampledAt: AT } }), 'agent');
    assert.equal(classifyForeground({ ...agent, sample: { pgid: 44, name: 'sleep', sampledAt: AT } }), 'other', '名字在名单里也不算：它不是这个会话自己的程序');
  });
});
