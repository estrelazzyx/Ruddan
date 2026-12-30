import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OfflineDispatcher, type DispatchRequest } from './links.ts';

const task = (id: string, environmentId = 'office'): DispatchRequest =>
  ({ id, environmentId, projectId: 'shop', prompt: '整理待办' });

test('FR-ORG-15 同一派活重投不重复入队，编号相同但目标、项目或内容改变时保留原队列', () => {
  const queue = new OfflineDispatcher({ isOnline: host => host === 'online' });
  queue.dispatch(task('one'));
  queue.dispatch(task('two'));
  const replay = queue.dispatch(task('one'));
  assert.equal(replay.status, 'queued');
  assert.deepEqual(queue.queued('office'), [task('one'), task('two')]);
  for (const changed of [{ environmentId: 'online' }, { projectId: 'another' }, { prompt: '另一任务' }]) {
    assert.throws(() => queue.dispatch({ ...task('one'), ...changed }), /标识/);
  }
  assert.deepEqual(queue.queued('office'), [task('one'), task('two')]);
});

test('FR-ORG-15 提前取件、重新上线后的重投和新任务都不能越过队首', () => {
  const live = new Set<string>();
  const queue = new OfflineDispatcher({ isOnline: host => live.has(host) });
  queue.dispatch(task('a'));
  queue.dispatch(task('b', 'remote'));
  assert.deepEqual(queue.release('office'), []);
  live.add('office');
  const replay = queue.dispatch(task('a'));
  assert.equal(replay.status, 'queued');
  if (replay.status === 'queued') assert.doesNotMatch(replay.reply.zh, /离线/);
  assert.equal(queue.dispatch(task('c')).status, 'queued');
  assert.deepEqual(queue.release('office'), [task('a'), task('c')]);
  assert.deepEqual(queue.release('office'), []);
  assert.equal(queue.dispatch(task('d')).status, 'sent');
  assert.deepEqual(queue.queued('remote'), [task('b', 'remote')]);
});

test('FR-ORG-15 输入、回执、查看结果与备选查询均不泄露队列的可变引用', () => {
  const original = task('a');
  const queue = new OfflineDispatcher({
    isOnline: host => host === 'ok',
    alternativesFor: request => {
      request.environmentId = 'changed';
      return ['office', 'ok', 'ok', 'retired', ''];
    },
  });
  const result = queue.dispatch(original);
  assert.equal(result.status, 'queued');
  if (result.status !== 'queued') return;
  assert.deepEqual(result.alternatives, ['ok']);
  original.prompt = '更换内容';
  result.request.environmentId = 'ok';
  queue.queued('office')[0]!.id = 'b';
  assert.deepEqual(queue.queued('office'), [task('a')]);
  assert.equal(queue.cancel('a'), true);
  assert.equal(queue.cancel('a'), false);
});

test('FR-ORG-15 重启恢复只收完整队列，拒绝重复标识和破损快照，不清空已有任务', () => {
  const options = { isOnline: () => false };
  const before = new OfflineDispatcher(options);
  before.dispatch(task('a'));
  before.dispatch(task('b', 'remote'));
  before.dispatch(task('c'));
  const saved = before.snapshot();
  const restored = new OfflineDispatcher(options);
  restored.restore(saved);
  saved[0]!.prompt = '过时内容';
  assert.deepEqual(before.queued('office'), [task('a'), task('c')]);
  assert.deepEqual(restored.queued('office'), [task('a'), task('c')]);
  assert.deepEqual(restored.queued('remote'), [task('b', 'remote')]);
  assert.throws(() => restored.restore([task('d'), task('d','remote')]), /标识/);
  assert.throws(() => restored.restore([task('e'), { ...task('f'), prompt: ' ' }]), TypeError);
  assert.deepEqual(restored.snapshot(), [task('a'), task('b', 'remote'), task('c')]);
});

test('FR-ORG-15 仅允许人明确转到仍有资格且在线的备选，旧操作不重复，同一任务只留一份', () => {
  const live = new Set<string>();
  let choices = ['backup'];
  const queue = new OfflineDispatcher({ isOnline: host => live.has(host), alternativesFor: () => choices });
  const actor = { kind: 'human', deviceId: 'local' } as const;
  queue.dispatch(task('a'));
  queue.dispatch(task('b', 'backup'));
  assert.equal(queue.reroute('a', 'office', 'backup', actor), false);
  live.add('backup');
  live.add('other');
  assert.equal(queue.reroute('a', 'office', 'other', actor), false);
  assert.equal(queue.reroute('a', 'office', 'backup', { kind: 'automation', name: 'agent' }), false);
  choices = [];
  assert.equal(queue.reroute('a', 'office', 'backup', actor), false);
  choices = ['backup'];
  assert.deepEqual(queue.queued('office'), [task('a')]);
  assert.equal(queue.reroute('a', 'office', 'backup', actor), true);
  assert.equal(queue.reroute('a', 'office', 'backup', actor), false);
  assert.deepEqual(queue.queued('office'), []);
  assert.throws(() => queue.dispatch(task('a')), /标识/);
  live.delete('backup');
  assert.deepEqual(queue.release('backup'), []);
  live.add('backup');
  assert.deepEqual(queue.release('backup'), [task('b','backup'), task('a', 'backup')]);
  assert.deepEqual(queue.release('backup'), []);
});
