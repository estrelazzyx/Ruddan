import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ForkForRollbackInput } from '@marina/provider-core';
import { policyFor } from './driver.ts';
import { verifiedFork } from './rollback.ts';

const cwd = process.cwd();
const base: ForkForRollbackInput = {
  threadId: 'local', command: ['codex', 'app-server'], resumeSessionId: 'source',
  providerTurnId: 'second', cwd, model: 'chosen', signal: new AbortController().signal,
};
const policy = policyFor('supervised');
type Reply = Record<string, unknown>;
type Operation = (method: string, params: Reply, value: Reply) => Reply;

function fake(change: Operation = (_method, _params, value) => value) {
  const requests: { method: string; params: Reply }[] = [];
  const request = async (method: string, params: Reply) => {
    requests.push({ method, params });
    const from = params.threadId === 'source';
    const branch = { id: 'branch', forkedFromId: 'source', cwd, status: { type: 'idle' } };
    if (method === 'thread/read') {
      return change(method, params, { thread: from ? { id: 'source', cwd, status: { type: 'notLoaded' } } : branch });
    }
    if (method === 'thread/turns/list') {
      assert.equal(params.itemsView, 'notLoaded');
      assert.equal(params.sortDirection, 'asc');
      if (!params.cursor) return change(method, params, { data: [{ id: 'first', status: 'completed' }], nextCursor: 'next' });
      assert.equal(params.cursor, 'next');
      const data = [{ id: 'second', status: 'interrupted' }];
      if (from) data.push({ id: 'third', status: 'completed' });
      return change(method, params, { data, nextCursor: null });
    }
    assert.equal(method, 'thread/fork');
    return change(method, params, { thread: branch });
  };
  return { request, requests };
}

it('FR-WS-06 分页核对至目标回合，只分叉一次，权限模式和模型不变', async () => {
  const { request, requests } = fake();
  assert.deepEqual(await verifiedFork(base, policy, request), { sessionId: 'branch', providerTurnId: 'second' });
  assert.deepEqual(requests.map(r => r.method), ['thread/read', 'thread/turns/list', 'thread/turns/list',
    'thread/fork', 'thread/read', 'thread/turns/list', 'thread/turns/list']);
  assert.deepEqual(requests[3]?.params, { threadId: 'source', lastTurnId: 'second', excludeTurns: true,
    ephemeral: false, cwd, model: 'chosen', approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
});

it('FR-WS-06 源会话、目录或回合证据不完整，连分叉也不申请', async () => {
  for (const transform of [
    () => ({ thread: { id: 'other', cwd, status: { type: 'idle' } } }),
    () => ({ thread: { id: 'source', cwd: '/', status: { type: 'idle' } } }),
    () => ({ thread: { id: 'source', cwd, status: { type: 'active' } } }),
  ]) {
    const f = fake((method, _, value) => method === 'thread/read' ? transform() : value);
    await assert.rejects(verifiedFork(base, policy, f.request));
    assert.equal(f.requests.length, 1);
  }
  for (const page of [
    { data: [], nextCursor: 'next' }, { data: [{ id: 'second', status: 'inProgress' }], nextCursor: null },
    { data: [{ id: 'first', status: 'completed' }], nextCursor: null },
    { data: [{ id: 'other', status: 'completed' }], nextCursor: null },
    { data: [{ id: 'second', status: 'completed' }], nextCursor: 'next' },
    { data: [{ id: 'second', status: 'completed' }] },
  ]) {
    const f = fake((_, p, v) => p.cursor ? page : v);
    await assert.rejects(verifiedFork(base, policy, f.request));
    assert.ok(!f.requests.some(r => r.method === 'thread/fork'));
  }
});

it('FR-WS-06 旧命令行忽略 lastTurnId、换序、缺轮或来源不符均不可采用', async () => {
  const extra = { id: 'third', status: 'completed' };
  const goal = { id: 'second', status: 'interrupted' };
  for (const data of [[goal, extra], [extra], [{ ...goal, status: 'completed' }], []]) {
    const f = fake((_, params, value) => params.threadId === 'branch' && params.cursor ? { data, nextCursor: null } : value);
    await assert.rejects(verifiedFork(base, policy, f.request));
  }
  for (const thread of [{ id: 'source', forkedFromId: 'source' }, { id: 'branch' }, { id: 'branch', forkedFromId: 'other' }]) {
    const f = fake((method, _, value) => method === 'thread/fork' ? { thread } : value);
    await assert.rejects(verifiedFork(base, policy, f.request));
  }
  const f = fake((method, params, value) => method === 'thread/read' && params.threadId === 'branch'
    ? { thread: { id: 'branch', cwd, status: { type: 'idle' }, forkedFromId: 'wrong' } } : value);
  await assert.rejects(verifiedFork(base, policy, f.request));
});

it('FR-WS-06 关闭服务时不继续分叉或采用已撤销的结果', async () => {
  for (const phase of ['before', 'after']) {
    const controller = new AbortController();
    const f = fake((method, params, value) => {
      if (method === 'thread/turns/list' && params.threadId === (phase === 'before' ? 'source' : 'branch')) controller.abort();
      return value;
    });
    await assert.rejects(verifiedFork({ ...base, signal: controller.signal }, policy, f.request));
    assert.equal(f.requests.filter(r => r.method === 'thread/fork').length, phase === 'before' ? 0 : 1);
  }
});
