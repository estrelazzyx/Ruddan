import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DelegationTask, ProviderCapabilities } from '../../../lib/transport.ts';
import { actions, canMessage, exitCode, locateAttempt, peerTitle, taskChoice, taskSources } from './tasks.ts';

test('留言目标沿当前父子关系显示，重试或缺少关联信息时不猜测上级名称', () => {
  const task = { title:'复查编码', parentThreadId:'parent', childThreadId:'child' };
  const child = { id:'child', delegatedFrom:'parent', parentTitle:'导出乱码' };
  assert.equal(peerTitle({id:'parent'},task), '复查编码');
  assert.equal(peerTitle(child,task), '导出乱码');
  assert.equal(peerTitle({...child, parentTitle:'   '},task), undefined);
  assert.equal(peerTitle({...child, id:'other-attempt'},task), undefined);
  assert.equal(peerTitle({...child, delegatedFrom:'unrelated'},task), undefined);
  assert.equal(peerTitle({id:'child'}, task), undefined);
});

test('旧回执不能定位到同名任务、别人的尝试或自己的新尝试', () => {
  const record = (taskId: string, ids: string[]): DelegationTask => ({
    taskId, title: '同名任务', parentThreadId: 'p', parentTaskId: null, childThreadId: 'c-' + taskId,
    driverId: 'codex', model: null, instanceId: null, worktree: 'root', state: 'completed', reason: null,
    consecutiveStartFailures: 0, createdAt: 1, updatedAt: 2, result: '回填 ' + taskId,
    attempts: ids.map((id, i) => ({ id, n: i + 1, state: i + 1 === ids.length ? 'completed' : 'failed',
      startedAt: 1, endedAt: 2, unproven: false })),
  });
  const cases = [record('a', ['a1']), record('b', ['b1', 'b2'])];
  const lookup = (taskId: string, attemptId: string) => locateAttempt(cases, { taskId, attemptId });
  assert.equal(lookup('a', 'b1'), null);
  assert.equal(lookup('a', 'missing'), null);
  assert.equal(lookup('missing', 'a1'), null);
  assert.equal(lookup('b', 'b1')?.current, false);
  assert.equal(lookup('b', 'b1')?.attempt.state, 'failed');
  assert.equal(lookup('b', 'b2')?.current, true);
  assert.equal(lookup('b', 'b2')?.task.result, '回填 b');
});

test('状态未知时只能核实进程，确认停止需要完整退出码，不能把空白当成正常退出', () => {
  assert.deepEqual(actions('unknown', true), ['confirmRunning', 'confirmStopped']);
  assert.deepEqual(actions('unknown', false), ['confirmStopped']);
  for (const [raw, value] of [['0', 0], ['-1', -1], ['  12 ', 12], ['2147483647', 2147483647], ['-2147483648', -2147483648]] as const) {
    assert.equal(exitCode(raw), value);
  }
  for (const raw of ['', ' ', '-', '1.0', '3e4', '0x10', '2147483648', '-2147483649', 'NaN']) assert.equal(exitCode(raw), undefined);
});

test('熔断、复位、重试与消息投递条件独立', () => {
  assert.deepEqual(actions('circuitOpen', true), ['reset']);
  for (const state of ['pending', 'failed'] as const) assert.deepEqual(actions(state, true), ['retry']);
  for (const state of ['starting', 'running', 'waiting'] as const) assert.deepEqual(actions(state, true), ['stop']);
  for (const state of ['completed', 'stopping', 'stopped'] as const) assert.deepEqual(actions(state, true), []);
  for (const state of ['running', 'waiting', 'completed'] as const) assert.equal(canMessage(state), true);
  for (const state of ['unknown', 'circuitOpen', 'failed', 'pending', 'starting', 'stopping', 'stopped'] as const) {
    assert.equal(canMessage(state), false);
  }
});

test('排除终端、不能判断回合或不能监督的模型，只有配置过的通用驱动可以委派', () => {
  const caps: ProviderCapabilities = {
    permissionModes: ['supervised'], detectsTurnEnds: true, structuredRequests: true, reportsUsage: true,
    supportsFork: false, supportsRollback: false, supportsImageInput: false, supportsResume: false,
    supportsModelSelection: true, supportsTurnEffort: true, output: 'structured',
  };
  const source = { driverId: 'codex', instanceId: null, capabilities: caps, label: 'Codex' };
  const choices = taskSources([
    { id: 'codex', capabilities: caps }, { id: 'acp', capabilities: caps },
    { id: 'pty', capabilities: { ...caps, output: 'terminal' } },
    { id: 'claude', capabilities: { ...caps, detectsTurnEnds: false } },
    { id: 'opencode', capabilities: { ...caps, permissionModes: ['fullAccess'] } },
  ], [], source, false);
  assert.deepEqual(choices.map(c => c.driverId), ['codex']);
  assert.equal(choices[0]?.capabilities.supportsTurnEffort, true);
  assert.equal(caps.supportsTurnEffort, true);
});

test('新委派只沿用父模型，明确选择的档位随草稿恢复。切换能力或账号不得悄悄降档派发', () => {
  const capabilities: ProviderCapabilities = {
    permissionModes: ['supervised'], detectsTurnEnds: true, structuredRequests: true, reportsUsage: true,
    supportsFork: false, supportsRollback: false, supportsImageInput: false, supportsResume: false,
    supportsModelSelection: true, supportsTurnEffort: true, supportsTurnModel: true, output: 'structured',
  };
  const agent = { driverId: 'codex', instanceId: null, label: 'Codex', capabilities };
  const parent = { driverId: 'codex', instanceId: null, model: 'gpt-6.3-astra', effort: 'persistent' };
  const initial = taskChoice([agent], parent, null);
  assert.equal(initial.model, parent.model);
  assert.equal(initial.effort, undefined);
  const saved = taskChoice([agent], parent, parent);
  assert.equal(saved.effort, parent.effort);
  assert.equal(saved.changed, false);
  const reduced = taskChoice([{ ...agent, capabilities: { ...capabilities, supportsTurnEffort: false } }], parent, parent);
  assert.equal(reduced.changed, true);
  assert.equal(reduced.effort, undefined);
  const limited = taskSources([{ id: 'codex', capabilities: { ...capabilities, supportsModelSelection: false } }], [], agent, false);
  assert.equal(limited[0]?.capabilities.supportsTurnModel, false);
  assert.equal(taskChoice(limited, parent, { ...parent, effort: undefined }).changed, true);
  assert.equal(taskChoice([agent], parent, { ...parent, model: 'gpt-5.5' }).changed, true);
  assert.equal(taskChoice([agent], parent, { ...parent, model: 'custom' }).changed, true);
  const other = taskChoice([agent], parent, { ...parent, instanceId: 'missing' });
  assert.equal(other.missing, true);
  assert.equal(other.model, null);
  assert.equal(other.effort, undefined);
  const profile = { ...agent, driverId: 'claude', instanceId: 'work' };
  const claude = { ...profile, model: 'claude-opus-5-5', effort: 'max' };
  const next = taskChoice([agent, profile], parent, claude);
  assert.equal(next.current?.instanceId, 'work');
  assert.equal(next.effort, 'max');
  assert.equal(taskChoice([profile], parent, { ...claude, model: 'claude-sonnet-4-6', effort: 'xhigh' }).changed, true);
});
