import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DelegationLink, DelegationTask, Transport, TransportEvent } from '../../../lib/transport.ts';
import type { Target } from '../../dispatch/targets.ts';
import { prepareStops, stopFamily } from './family-stop.ts';

const parent = 'parent-A';
const link: DelegationLink = { id: 'pair-1', threadId: parent, environmentId: 'B', targetThreadId: 'chat-B',
  state: 'unverified', createdAt: 1, updatedAt: 1 };
const task = {
  title: '同名任务', taskId: 'original', parentThreadId: 'chat-B', childThreadId: 'child-B', state: 'running',
  result: '这段正文不能复制到来源', driverId: 'codex',
  attempts: [{ n: 1, id: 'original:1', state: 'running', endedAt: null, unproven: false, startedAt: 1 }],
} as DelegationTask;

function hosts() {
  const source: unknown[] = [];
  const writes: unknown[] = [];
  const calls: string[] = [];
  const listeners = new Set<(e: TransportEvent) => void>();
  const subscribe = (fn: (event: TransportEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn); };
  const state = {
    approved: true, online: true, authorized: true, sourceAllowed: true, drop: false,
    record: { ...link, state: 'stopRequested' } as DelegationLink,
    current: task, missing: false, loseReceipt: false,
  };
  const root = { connectionState: 'online', supports: () => state.sourceAllowed, subscribe,
    async call(method: string, params: unknown) {
      calls.push(method);
      source.push(params);
      assert.equal(method, 'delegation.list');
      return { links: [state.record] };
    },
  } as unknown as Transport;
  const remote = { supports: () => state.authorized, subscribe,
    async call(method: string, input: unknown) {
      calls.push(method);
      if (method === 'delegation.lookupLink') {
        if (state.drop) listeners.forEach(fn => fn({ type: 'connection.health', state: 'offline', detail: null }));
        return state.missing ? { state: 'missing' } : { state: 'found', task: state.current };
      }
      writes.push(input);
      if (state.loseReceipt) throw new Error('outcome_unknown');
      assert.equal(method, 'delegation.control');
      return { task: state.current };
    },
  } as unknown as Transport;
  const target: Target = { client: remote, key: 'key-B', id: 'B', name: '同名', address: 'server-B',
    primary: false, temporary: true, status: () => state.online ? 'online' : 'offline' };
  const review = () => prepareStops(root, parent, [link], [target]);
  const stop = async () => {
    calls.push('thread.stop');
    return state.approved ? parent : undefined;
  };
  return { state, root, target, source, calls, writes, review, stop, listeners };
}

test('FR-ORG-03 · 在线已配对目标先核对，来源停止落盘后复查两端，只停止列出的第一次尝试', async () => {
  const h = hosts();
  const plan = await h.review();
  assert.equal(plan.length, 1);
  assert.equal(plan[0]?.title, task.title);
  assert.deepEqual(h.calls, ['delegation.lookupLink']);
  assert.equal(h.writes.length, 0);
  assert.equal(await stopFamily(h.root, parent, plan, h.stop), 1);
  assert.deepEqual(h.calls, ['delegation.lookupLink', 'thread.stop', 'delegation.list',
    'delegation.lookupLink', 'delegation.control']);
  assert.deepEqual(h.source, [{ threadId: parent }]);
  assert.equal(h.writes.length, 1);
  const { commandId, ...params } = h.writes[0] as Record<string, unknown>;
  assert.ok(commandId);
  assert.deepEqual(params, { threadId: link.targetThreadId, taskId: task.taskId, attemptId: 'original:1', action: 'stop' });
  assert.equal(h.listeners.size, 0);
});

test('FR-ORG-03 · 离线、仅查看、旧关联或任务已结束绝不加入停止范围，不在重连时补发', async () => {
  for (const kind of ['offline','viewer','local','missing','wrong','unknown','retry','pending','different-parent','unproven','prior-stop']) {
    const h = hosts();
    const t = h.state;
    if (kind === 'offline') t.online = false;
    if (kind === 'viewer') t.authorized = false;
    if (kind === 'local') h.target.primary = true;
    if (kind === 'missing') t.missing = true;
    if (kind === 'wrong') t.current = { ...task, parentThreadId: 'other' };
    if (kind === 'unknown') t.current = { ...task, state: 'unknown' };
    if (kind === 'pending') t.current = { ...task, waitingForCheckpoint: true };
    if (kind === 'retry') t.current = { ...task, attempts: [...task.attempts, { ...task.attempts[0]!, id: 'original:2', n: 2 }] };
    if (kind === 'unproven') t.current = { ...task, attempts: [{ ...task.attempts[0]!, unproven: true }] };
    const plan = await prepareStops(h.root, parent,
      [kind === 'prior-stop' ? h.state.record : kind === 'different-parent' ? { ...link, threadId: 'other' } : link], [h.target]);
    assert.deepEqual(plan, [], kind);
    if (['offline','viewer','local','different-parent','prior-stop'].includes(kind)) assert.deepEqual(h.calls, [], kind);
    t.online = true;
    t.authorized = true;
    t.current = task;
    assert.equal(await stopFamily(h.root, parent, plan, h.stop), 0);
    assert.equal(h.writes.length, 0, kind);
  }
});

test('FR-ORG-03 · 确认期间换目标、停止未落盘、断线后又在线、权限收回和换尝试都不误停', async () => {
  for (const kind of ['no-receipt','no-record','other-source','other-chat','other-host','other-task','offline','revoked','dropped',
    'revoked-source','unverified','finished','retry','invalid-id','unproven','renamed','checkpoint','lost-target-receipt']) {
    const h = hosts();
    const plan = await h.review();
    assert.equal(plan.length, 1);
    const t = h.state;
    if (kind === 'no-receipt') t.approved = false;
    if (kind === 'no-record') t.record = { ...t.record, id: 'other' };
    if (kind === 'other-source') t.record = { ...t.record, threadId: 'other' };
    if (kind === 'other-chat') t.record = { ...t.record, targetThreadId: 'other' };
    if (kind === 'other-host') t.record = { ...t.record, environmentId: 'C' };
    if (kind === 'other-task') t.current = { ...task, taskId: 'other', attempts: [{ ...task.attempts[0]!, id: 'other:1' }] };
    if (kind === 'offline') t.online = false;
    if (kind === 'revoked') t.authorized = false;
    if (kind === 'revoked-source') t.sourceAllowed = false;
    if (kind === 'dropped') t.drop = true;
    if (kind === 'unverified') t.record = link;
    if (kind === 'renamed') t.current = { ...task, title: 'new' };
    if (kind === 'finished') t.current = { ...task, state: 'completed' };
    if (kind === 'checkpoint') t.current = { ...task, waitingForCheckpoint: true };
    if (kind === 'invalid-id') t.current = { ...task, attempts: [{ ...task.attempts[0]!, id: 'fake' }] };
    if (kind === 'unproven') t.current = { ...task, attempts: [{ ...task.attempts[0]!, unproven: true }] };
    if (kind === 'retry') t.current = { ...task, attempts: [...task.attempts, { ...task.attempts[0]!, n: 2, id: 'original:2' }] };
    if (kind === 'lost-target-receipt') t.loseReceipt = true;
    const count = await stopFamily(h.root, parent, plan, h.stop);
    assert.equal(count, kind === 'no-receipt' ? undefined : 0, kind);
    assert.equal(h.writes.length, kind === 'lost-target-receipt' ? 1 : 0, kind);
    assert.equal(h.listeners.size, 0, kind);
  }
});

test('FR-ORG-03 · 多个环境任务同名同编号，某一台断开或回执丢失，不连带取消其他目标也不重发', async () => {
  for (const failure of ['offline', 'no-receipt', 'not-recorded']) {
    const a = hosts(), b = hosts();
    const other: DelegationLink = { ...link, id: 'pair-2', environmentId: 'C' };
    const host = { ...b.target, key: 'key-C', id: 'C', address: 'server-C' };
    const root = {
      ...a.root,
      async call() {
        return { links: [a.state.record, { ...other, state: failure === 'not-recorded' ? 'unverified' : 'stopRequested' }] };
      },
    } as unknown as Transport;
    const plan = await prepareStops(root, parent, [link, other], [a.target, host]);
    assert.deepEqual(plan.map(r => r.target.address), ['server-B', 'server-C']);
    b.state.online = failure !== 'offline';
    b.state.loseReceipt = failure === 'no-receipt';
    assert.equal(await stopFamily(root, parent, plan, a.stop), 1, failure);
    assert.equal(a.writes.length, 1);
    assert.equal(b.writes.length, failure === 'no-receipt' ? 1 : 0);
    assert.equal(a.listeners.size + b.listeners.size, 0);
  }
});

test('FR-ORG-03 · 来源没回执和来源已停止后无法复查要区分，都不发送远端请求', async () => {
  const a = hosts();
  const plan = await a.review();
  const fail = async (): Promise<never> => { throw new Error('connection closed'); };
  assert.equal(await stopFamily(a.root, parent, plan, fail), undefined);
  assert.equal(await stopFamily({ ...a.root, call: fail }, parent, plan, a.stop), 0);
  assert.equal(a.writes.length, 0);
  assert.equal(a.listeners.size, 0);
});
