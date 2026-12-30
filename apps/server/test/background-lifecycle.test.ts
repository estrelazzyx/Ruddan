import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import { scratch } from '../src/workspace/test-helpers.ts';
import { bootKernel, waitFor } from './helpers.ts';

async function fixture(t: TestContext) {
  const root = scratch('background');
  let k = bootKernel(root.dir);
  t.after(() => { try { k.close(); } finally { root.cleanup(); } });
  const created = await k.orchestrator.execute({ commandId: 'project', type: 'thread.create', driverId: 'fake',
    command: ['/fake/agent'], projectRoot: root.dir, mode: 'autoAcceptEdits' });
  assert.ok(created.ok && created.threadId);
  const id = created.threadId;
  let n = 0;
  async function begin() {
    const sent = await k.orchestrator.execute({ commandId: 'm' + ++n, type: 'thread.send', threadId: id, text: 'hang' });
    assert.ok(sent.ok);
    await waitFor(() => k.adapter!.sessions.some(s => s.alive && s.received.includes('write:hang')), '任务进行中');
  }
  await begin();
  const report = (event: ProviderEvent) => k.adapter!.sessions.at(-1)!.report(event);
  const launch = (taskId: string, scope: 'turn' | 'session' = 'session') =>
    report({ type: 'background.started', taskId, name: '检查结果', scope });
  const end = (taskId: string, outcome?: 'failed' | 'interrupted' | 'unconfirmed') => report({ type: 'background.ended', taskId, outcome });
  const finish = (reason: 'completed' | 'interrupted' | 'error' = 'completed') => report({ type: 'turn.ended', reason });
  const events = () => k.store.readEvents(id, 1, 500);
  const state = () => k.store.getThread(id)!;
  const open = () => k.orchestrator.activitySnapshot().find(row => row.threadId === id)?.backgroundTasks ?? 0;
  const ready = () => k.orchestrator.inboxListing({ threadId: id }).items.filter(item => item.kind === 'review').length;
  const recover = () => { k.abandon(); k = bootKernel(root.dir); };
  return { id, get k() { return k; }, begin, launch, end, finish, events, state, ready, open, recover };
}

it('FR-INB-10、FR-THR-08 父回合先完成，等最后一项会话级任务结束才就绪、通知和允许回收', async t => {
  const f = await fixture(t);
  const first = 'private-worker-1';
  f.launch(first);
  f.launch(first);
  f.launch('second');
  assert.equal(f.open(), 2);
  f.finish();
  assert.equal(f.ready(), 0);
  assert.equal(f.state().statusReason, 'background:running');
  assert.equal(f.k.orchestrator.hasWorkspaceJob(f.id), true);
  f.end(first);
  f.end(first);
  assert.equal(f.open(), 1);
  assert.equal(f.ready(), 0);
  f.end('second');
  assert.equal(f.open(), 0);
  assert.equal(f.state().statusReason, 'turn:completed');
  assert.equal(f.ready(), 1);
  const stream = f.events();
  const started = stream.filter(e => e.payload.type === 'background.started');
  const ends = stream.map(e => e.payload).filter(e => e.type === 'background.ended');
  assert.equal(started.length, 2);
  assert.deepEqual(ends.map(e => [e.startedSeq, e.outcome]), started.map(e => [e.seq, 'ended']));
  assert.doesNotMatch(JSON.stringify(stream), /private-worker-1/);
  assert.equal(stream.filter(e => e.payload.type === 'thread.state' && e.payload.reason === 'turn:completed').length, 1);
  assert.equal(stream.filter(e => e.payload.type === 'turn.end').length, 1);
});

for (const reason of ['completed', 'interrupted', 'error'] as const) {
  it('FR-PRV-06 仅依附本轮的子任务收尾，独立后台工作仍有保护 · ' + reason, async t => {
    const f = await fixture(t);
    f.launch('bound', 'turn');
    f.launch('independent');
    f.finish(reason);
    assert.equal(f.open(), 1);
    assert.equal(f.ready(), 0);
    f.end('bound');
    f.k.adapter!.sessions[0]!.exit(1);
    assert.equal(f.open(), 0);
    assert.equal(f.ready(), 0);
    const events = f.events().map(e => e.payload);
    assert.deepEqual(events.filter(e => e.type === 'background.ended').map(e => e.outcome), ['unconfirmed', 'unconfirmed']);
    assert.equal(f.k.orchestrator.hasWorkspaceJob(f.id), false);
    if (reason === 'error') assert.equal(f.state().status, 'failed');
    if (reason === 'completed') assert.equal(f.state().statusReason, 'background:incomplete');
  });
}

it('FR-PRV-06 主机重启会结束活跃任务，原来等待后台工作的空闲线程不会被漏掉或误报成功', async t => {
  const f = await fixture(t);
  f.launch('one');
  f.finish();
  f.recover();
  const events = f.events();
  assert.equal(f.open(), 0);
  assert.equal(f.ready(), 0);
  assert.equal(f.state().statusReason, 'background:incomplete');
  const closed = events.map(e => e.payload).filter(e => e.type === 'background.ended');
  assert.deepEqual(closed.map(e => e.outcome), ['unconfirmed']);
  f.recover();
  assert.deepEqual(f.events(), events);
  await f.begin();
  f.launch('one');
  f.finish();
  f.end('one');
  assert.equal(f.ready(), 1);
});

it('FR-INB-10 一个后台任务失败，其他任务正常结束也不发就绪通知。下一轮独立结算', async t => {
  const f = await fixture(t);
  f.launch('one');
  f.launch('two');
  f.finish();
  f.end('one', 'failed');
  f.end('two');
  assert.equal(f.ready(), 0);
  assert.equal(f.open(), 0);
  assert.equal(f.state().statusReason, 'background:incomplete');
  f.k.adapter!.sessions[0]!.exit(0);
  assert.equal(f.state().statusReason, 'background:incomplete');
  await f.begin();
  f.finish();
  assert.equal(f.ready(), 1);
});

for (const when of ['父回合内', '只剩后台任务'] as const) {
  it('FR-PRM-08、FR-THR-08 切换权限等后台任务结束，再用新模式交付排队消息一次 · ' + when, async t => {
    const f = await fixture(t);
    const original = f.k.adapter!.sessions[0]!;
    f.launch('one');
    f.launch('two');
    if (when === '只剩后台任务') f.finish();
    const switched = await f.k.orchestrator.execute({
      commandId: 'tighten', type: 'thread.setMode', threadId: f.id, mode: 'supervised',
    });
    assert.ok(switched.ok);
    assert.equal(f.state().mode, 'supervised');
    assert.equal(original.alive, true);
    const sent = await f.k.orchestrator.execute({
      commandId: 'follow', type: 'thread.send', threadId: f.id, text: '下一轮',
    });
    assert.ok(sent.ok);
    if (when === '父回合内') f.finish();
    f.end('one');
    assert.equal(original.alive, true);
    assert.deepEqual(original.received, ['write:hang']);
    assert.equal(f.k.orchestrator.getThread(f.id)?.pendingFollowUps, 1);
    f.end('two');
    await waitFor(() => f.k.adapter!.sessions[1]?.received.length === 1, '按新模式发送排队消息');
    assert.equal(original.alive, false);
    assert.equal(f.k.adapter!.sessions[1]?.input.mode, 'supervised');
    assert.deepEqual(f.k.adapter!.sessions[1]?.received, ['write:下一轮']);
    assert.ok(switched.warning?.includes('后台'));
    assert.equal(f.k.orchestrator.getThread(f.id)?.pendingFollowUps, 0);
    assert.equal(f.events().filter(e => e.payload.type === 'user.message').length, 2);
  });
}

it('FR-ORG-02 · 原生子智能体只展示公开的角色和时间，分页和同名任务可区分，私有编号不出站', async t => {
  const f = await fixture(t);
  const worker = f.k.adapter!.sessions.at(-1)!;
  worker.report({ type:'background.started', taskId:'private-a', name:'检查结果', nativeAgent:true });
  f.launch('private-b');
  worker.report({ type:'background.started', taskId:'private-c', name:'private-c', nativeAgent:true });
  f.end('private-b');
  f.end('private-a');
  worker.exit(0);
  const stream = f.events();
  const starts = stream.flatMap(e=>e.payload.type==='background.started'?[{ seq:e.seq, at:e.at, ...e.payload }]:[]);
  const ends = stream.flatMap(e=>e.payload.type==='background.ended'?[e.payload]:[]);
  assert.deepEqual(starts.map(row=>row.nativeAgent),[true,undefined,true]);
  assert.equal(ends.length,3);
  assert.equal(ends[0]?.nativeAgent,undefined);
  assert.deepEqual(ends[1]?.nativeAgent,{name:'检查结果',startedAt:starts[0]!.at});
  assert.equal(ends[1]?.startedSeq,starts[0]!.seq);
  assert.deepEqual(ends[2]?.nativeAgent,{name:null,startedAt:starts[2]!.at});
  assert.equal(ends[2]?.outcome,'unconfirmed');
  assert.doesNotMatch(JSON.stringify([starts,ends]),/private-|agentThreadId|taskId/);
});
