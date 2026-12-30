import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DelegationAttempt, DelegationTask, LinkLookup, ProjectInfo, ThreadSummary, Transport } from '../../../lib/transport.ts';
import type { Target } from '../../dispatch/targets.ts';
import { canStop, linkId, receipt, submitLinked } from './linked.ts';

function task(state: DelegationTask['state'], changes: Partial<DelegationAttempt> = {}, retry = false): LinkLookup {
  const first: DelegationAttempt = { n: 1, id: 'one:1', state: 'running', startedAt: 1, endedAt: null, unproven: false, ...changes };
  const attempts = retry ? [first, { ...first, n: 2, id: 'one:2', state: 'running' as const, endedAt: null }] : [first];
  return { state: 'found', task: { state, taskId: 'one', attempts } as DelegationTask };
}

test('跨环境 · 无结果、未知退出、待补存均不能核销或停止后一次尝试', () => {
  assert.equal(receipt({ state: 'missing' }), undefined);
  assert.deepEqual(receipt({ state: 'withdrawn' }), { state: 'withdrawn' });
  const stopped = { state: 'stopped' as const, endedAt: 3 };
  assert.deepEqual(receipt(task('stopped', stopped)), { state: 'stopped', taskId: 'one', attemptId: 'one:1' });
  for (const lookup of [task('starting'), task('stopping'), task('unknown', stopped),
    task('failed', { ...stopped, unproven: true }), task('completed', { state: 'completed' }),
    task('stopped', { ...stopped, id: 'two:1' })]) assert.equal(receipt(lookup), undefined);
  const waiting = task('waiting');
  if (waiting.state === 'found') waiting.task.waitingForCheckpoint = true;
  assert.equal(canStop(waiting), false);
  assert.equal(canStop(task('running')), true);
  const again = task('running', { state: 'failed', endedAt: 4 }, true);
  assert.equal(canStop(again), false);
  assert.deepEqual(receipt(again), { state: 'failed', taskId: 'one', attemptId: 'one:1' });
});

function hosts(scenario = 'send') {
  const dest = { id: 'parent', environmentId: 'B', projectId: 'root-B', title: '项目',
    provider: { capabilities: { output: 'structured' } } } as ThreadSummary;
  const project = { id: 'root-B', root: '/B' } as ProjectInfo;
  const id = linkId();
  const link = { id, targetThreadId: dest.id, environmentId: dest.environmentId, state: 'unverified' };
  const log: Array<[string, string, unknown]> = [];
  let open = true;
  const source = { connectionState: 'online', supports: () => scenario !== 'viewer',
    async call(method: string, params: unknown) {
      log.push(['source', method, params]);
      if (method === 'delegation.link') {
        if (scenario === 'closed') open = false;
        return { fresh: scenario !== 'duplicate', link };
      }
      assert.equal(method, 'delegation.list');
      return { links: [{ ...link, state: scenario === 'stopped' ? 'stopRequested' : 'unverified' }] };
    },
  } as unknown as Transport;
  const client = { supports: () => scenario !== 'old',
    async call(method: string, params: unknown) {
      log.push(['target', method, params]);
      if (method === 'project.list') return { projects: scenario === 'moved' ? [{ ...project, root: '/new' }] : [project] };
      if (method === 'thread.get') return { thread: scenario === 'wrong' ? { ...dest, id: 'same-title' } : dest };
      if (method === 'delegation.list') return { links: [], createBlocked: scenario === 'bot' ? 'im' : null };
      assert.equal(method, 'delegation.create');
    },
  } as unknown as Transport;
  const target: Target = { id: 'B', name: 'B', address: 'B', primary: scenario === 'local', key: 'B', client,
    temporary: false, status: () => scenario === 'offline' ? 'offline' : 'online' };
  const submit = () => submitLinked(source, 'source-chat', { target, thread: dest, project },
    { driverId: 'codex', prompt: 'send only this', model: 'gpt-5.5', effort: 'high', worktree: 'new' }, id, () => open);
  return { submit, id, log };
}

test('跨环境 · 两端授权有效，只在选定目标发送明确核对的任务和执行选项', async () => {
  const { submit, id, log } = hosts();
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.equal(await submit(), 'accepted');
  const writes = log.filter(([, method]) => ['delegation.link', 'delegation.create'].includes(method));
  assert.deepEqual(writes, [
    ['source', 'delegation.link', { threadId: 'source-chat', id, action: 'reserve', environmentId: 'B', targetThreadId: 'parent' }],
    ['target', 'delegation.create', { threadId: 'parent', commandId: 'rd-linked-' + id, driverId: 'codex',
      prompt: 'send only this', model: 'gpt-5.5', effort: 'high', worktree: 'new', linked: { environmentId: 'B', projectId: 'root-B' } }],
  ]);
});

test('跨环境 · 旧主机、只读、离线、项目或目标改变、机器人均不能登记，关闭、重复或父停止后不补发', async () => {
  for (const scenario of ['old','local','viewer','offline','moved','wrong','bot','closed','duplicate','stopped']) {
    const { submit, log } = hosts(scenario);
    const registered = ['closed', 'duplicate', 'stopped'].includes(scenario);
    assert.equal(await submit(), registered ? 'check' : 'changed', scenario);
    assert.equal(log.some(([,method]) => method === 'delegation.link'), registered, scenario);
    assert.equal(log.some(([,method]) => method === 'delegation.create'), false, scenario);
  }
});
