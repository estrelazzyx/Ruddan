/** FR-INB-10。用真实内核和 SQLite，只移动测试时钟，不等待实际的十分钟。 */
import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { signalFromThreadEvent } from '@marina/notify-core';
import { scratch } from '../src/workspace/test-helpers.ts';
import { bootKernel, waitFor } from './helpers.ts';

async function fixture(t: TestContext) {
  const root = scratch('waits');
  let now = Date.now() - 3600000;
  const boot = () => bootKernel(root.dir, undefined, { now: () => now });
  let k = boot();
  let next = 0;
  const key = () => 'req-' + ++next;
  t.after(() => { try { k.close(); } finally { root.cleanup(); } });
  const create = async () => {
    const created = await k.orchestrator.execute({ commandId: key(), type: 'thread.create', driverId: 'fake',
      command: ['/fake/agent'], projectRoot: root.dir });
    assert.ok(created.ok && created.threadId);
    return created.threadId;
  };
  const summary = (id: string) => k.orchestrator.getThread(id)!;
  const wait = (id: string, source: unknown, expectedLastSeq = summary(id).lastSeq, commandId = key()) =>
    k.orchestrator.execute({ commandId, type: 'thread.wait', threadId: id, source, expectedLastSeq });
  const send = async (id: string, text = 'hang') => {
    const n = k.adapter!.sessions.reduce((sum, s) => sum + s.received.length, 0);
    const sent = await k.orchestrator.execute({ commandId: key(), type: 'thread.send', threadId: id, text });
    assert.ok(sent.ok, JSON.stringify(sent));
    await waitFor(() => k.adapter!.sessions.reduce((sum, s) => sum + s.received.length, 0) > n, '消息写入提供方');
    return k.adapter!.sessions.find(s => s.alive && s.input.threadId === id)!;
  };
  const reminders = (id: string) => k.orchestrator.inboxListing({ threadId: id }).items.filter(item => item.kind === 'waiting');
  const advance = (ms: number) => { now += ms; k.orchestrator.waits.tick(); };
  const restart = () => { k.abandon(); k = boot(); };
  const linked = (id: string, state: string) => {
    const pr = { id: '17', state, url: 'https://example.test/pr/17' };
    k.db.raw.prepare('INSERT OR REPLACE INTO thread_pr(thread_id,pr) VALUES(?,?)').run(id, JSON.stringify(pr));
    k.orchestrator.waits.prChanged(id);
  };
  return { get k() { return k; }, get now() { return now; }, create, wait, summary, send, key, advance, reminders, restart, linked };
}

it('FR-INB-10 外部审批与提问绑定用户答复，多个设备都能读出唤醒源，不额外升级', async t => {
  const f = await fixture(t);
  for (const kind of ['question', 'permission']) {
    const id = await f.create();
    const session = await f.send(id, 'ask-' + kind);
    assert.equal(f.summary(id).status, 'waiting');
    const waiting = { reason: kind === 'permission' ? 'approval' : 'question', wakeSource: 'external' };
    assert.deepEqual(f.summary(id).waitingFor, waiting);
    assert.deepEqual(f.k.orchestrator.listThreads().find(s => s.id === id)?.waitingFor, waiting);
    f.advance(601000);
    assert.equal(f.reminders(id).length, 0);
    const [item] = f.k.store.listOpenInboxItems(id);
    assert.ok(item);
    const res = await f.k.orchestrator.execute({ type: 'thread.respond', commandId: f.key(), threadId: id,
      requestId: item.requestId, response: { optionId: kind === 'permission' ? 'allow' : 'a' } });
    assert.ok(res.ok);
    assert.equal(f.summary(id).waitingFor, null);
    session.finishTurn();
  }
});

it('FR-INB-10 无来源等待满十分钟只升级一次，恢复执行时移除待办', async t => {
  const f = await fixture(t);
  const id = await f.create();
  f.k.orchestrator.commit(id, [], { state: 'waiting', reason: '等待外部结果' });
  assert.equal(f.summary(id).waitingFor?.wakeSource, null);
  f.advance(599999);
  assert.equal(f.reminders(id).length, 0);
  f.advance(1);
  assert.equal(f.reminders(id).length, 1);
  const first = f.reminders(id)[0]!.id;
  f.advance(600001);
  assert.deepEqual(f.reminders(id).map(r => r.id), [first]);
  f.k.orchestrator.commit(id, [], { state: 'running', reason: 'resumed' });
  assert.deepEqual(f.reminders(id), []);
});

it('FR-INB-10 定时等待可重启、撤销、按原编号重试。到期只升一条待办，不发给智能体', async t => {
  const f = await fixture(t);
  const id = await f.create();
  const source = { kind: 'timer', dueAt: f.now + 15000 };
  const seq = f.summary(id).lastSeq;
  const result = await f.wait(id, source, seq, 'once');
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(await f.wait(id, source, seq, 'once'), result);
  assert.equal((await f.wait(id, null, seq)).ok, false);
  assert.ok((await f.wait(id, null)).ok);
  assert.equal(f.summary(id).waitingFor, null);
  f.advance(16000);
  assert.equal(f.reminders(id).length, 0);
  source.dueAt = f.now + 25000;
  assert.ok((await f.wait(id, source)).ok);
  f.restart();
  assert.equal(f.summary(id).status, 'waiting');
  assert.equal(f.summary(id).waitingFor?.wakeSource, 'timer');
  assert.equal(f.summary(id).waitingFor?.dueAt, source.dueAt);
  f.advance(24999);
  assert.equal(f.reminders(id).length, 0);
  f.advance(1);
  assert.equal(f.summary(id).status, 'idle');
  assert.equal(f.summary(id).waitingFor, null);
  assert.equal(f.reminders(id).length, 1);
  assert.match(f.reminders(id)[0]!.summary, /时间/);
  assert.equal(f.k.adapter!.sessions.length, 0);
  f.restart();
  f.advance(600000);
  assert.equal(f.reminders(id).length, 1);
  const session = await f.send(id);
  assert.equal(f.reminders(id).length, 0);
  session.finishTurn();
});

it('FR-INB-10 同时等待子智能体和未关闭 PR。两者都结束后才提醒，重启和重复同步不重复提醒', async t => {
  const f = await fixture(t);
  const worker = await f.create();
  const caller = await f.create();
  const session = await f.send(worker);
  f.linked(worker, 'open');
  session.report({ type: 'background.started', taskId: 'worker', name: '测试' });
  assert.ok((await f.wait(caller, { kind: 'thread', threadId: worker })).ok);
  session.finishTurn();
  assert.equal(f.summary(caller).status, 'waiting');
  assert.equal(f.reminders(caller).length, 0);
  session.report({ type: 'background.ended', taskId: 'worker' });
  assert.equal(f.summary(worker).waitingFor?.reason, 'pr-open');
  assert.equal(f.summary(caller).waitingFor?.wakeSource, 'thread');
  assert.equal(f.reminders(caller).length, 0);
  // PR 仍可审查，依赖方要等到真正关闭。
  assert.equal(f.k.orchestrator.inboxListing({ threadId: worker }).items.some(r => r.kind === 'review'), true);
  f.restart();
  assert.equal(f.summary(caller).status, 'waiting');
  assert.equal(f.reminders(caller).length, 0);
  f.linked(worker, 'merged');
  assert.equal(f.summary(worker).waitingFor, null);
  assert.equal(f.summary(caller).status, 'idle');
  assert.equal(f.reminders(caller).length, 1);
  assert.match(f.reminders(caller)[0]!.summary, /完成/);
  f.linked(worker, 'merged');
  f.restart();
  assert.equal(f.reminders(caller).length, 1);
  assert.equal(f.k.adapter!.sessions.length, 0);
});

it('FR-INB-10 拒绝自等、环路、未知目标、无效定时和伪造来源，目标归档后通知等待者核对', async t => {
  const f = await fixture(t);
  const [a, b, c] = await Promise.all([f.create(), f.create(), f.create()]);
  for (const source of [{ kind: 'timer', dueAt: f.now }, { kind: 'timer', dueAt: 1.5 }, { kind: 'thread', threadId: a },
    { kind: 'thread', threadId: 'does-not-exist' }, { kind: 'external', description: 'user-response' },
    { kind: 'thread', threadId: b, other: 'x' }, undefined]) {
    assert.equal((await f.wait(a!, source)).ok, false);
  }
  assert.equal(f.summary(a!).waitingFor, null);
  assert.ok((await f.wait(a!, { kind: 'thread', threadId: b })).ok);
  assert.ok((await f.wait(b!, { kind: 'thread', threadId: c })).ok);
  assert.equal((await f.wait(c!, { kind: 'thread', threadId: a })).ok, false);
  const archived = await f.k.orchestrator.execute({ commandId: f.key(), type: 'thread.archive', threadId: c });
  assert.ok(archived.ok);
  assert.equal(f.reminders(b!).length, 1);
  assert.match(f.reminders(b!)[0]!.summary, /核对/);
  assert.equal(f.summary(a!).status, 'waiting');
  assert.ok((await f.wait(a!, null)).ok);
  assert.equal(f.summary(a!).status, 'idle');
});

it('FR-INB-10 主机在写入 PR 关闭结果后重启，重新对账清掉旧标记并且只提醒一次', async t => {
  const f = await fixture(t);
  const a = await f.create();
  const b = await f.create();
  const session = await f.send(b);
  f.linked(b, 'open');
  assert.ok((await f.wait(a, { kind: 'thread', threadId: b })).ok);
  session.finishTurn();
  assert.equal(f.summary(b).waitingFor?.reason, 'pr-open');
  f.k.db.raw.prepare("UPDATE thread_pr SET pr=json_set(pr,'$.state','closed') WHERE thread_id=?").run(b);
  f.restart();
  assert.equal(f.summary(b).waitingFor, null);
  assert.equal(f.reminders(a).length, 1);
  f.restart();
  assert.equal(f.reminders(a).length, 1);
});

it('FR-PRM-08 主动等待时切换模式不挂起新消息，原会话按需退出，取消后按新模式继续', async t => {
  const f = await fixture(t);
  const id = await f.create();
  const session = await f.send(id);
  session.finishTurn();
  assert.ok((await f.wait(id, { kind: 'timer', dueAt: f.now + 120000 })).ok);
  const mode = await f.k.orchestrator.execute({ commandId: f.key(), type: 'thread.setMode', threadId: id, mode: 'autoAcceptEdits' });
  assert.ok(mode.ok);
  assert.equal(session.alive, false);
  assert.equal(f.summary(id).waitingFor?.wakeSource, 'timer');
  assert.ok((await f.wait(id, null)).ok);
  const next = await f.send(id);
  assert.equal(next.input.mode, 'autoAcceptEdits');
  assert.deepEqual(next.received, ['write:hang']);
});

it('FR-INB-10 目标会话意外退出、没有回合结束信号时，依赖者收到核对提醒', async t => {
  const f = await fixture(t);
  const a = await f.create();
  const b = await f.create();
  const session = await f.send(b);
  assert.ok((await f.wait(a, { kind: 'thread', threadId: b })).ok);
  session.exit(1);
  assert.equal(f.summary(a).status, 'idle');
  assert.equal(f.reminders(a).length, 1);
  assert.match(f.reminders(a)[0]!.summary, /核对/);
});

it('FR-INB-10 等待原因写着审批却没有任何真实请求时，不能假定必定有用户答复', async t => {
  const f = await fixture(t);
  const id = await f.create();
  f.k.orchestrator.commit(id, [], { state: 'waiting', reason: 'approval' });
  assert.equal(f.summary(id).waitingFor?.wakeSource, null);
  f.advance(600000);
  assert.equal(f.reminders(id).length, 1);
});

it('FR-INB-05、08、10 设等待、重启、取消和自然到期不替换原审查，也不重发就绪通知', async t => {
  const f = await fixture(t);
  const id = await f.create();
  (await f.send(id)).finishTurn();
  const review = () => f.k.orchestrator.inboxListing({ threadId: id, includeSnoozed: true }).items.filter(i => i.kind === 'review');
  const [first] = review();
  assert.ok(first);
  const later = Date.now() + 3600000;
  assert.equal(f.k.modules.inbox.snooze(first.id, later).ok, true);
  const timer = { kind: 'timer', dueAt: f.now + 20000 };
  assert.ok((await f.wait(id, timer)).ok);
  assert.deepEqual(review().map(i => i.id), [first.id]);
  f.restart();
  const notified: string[] = [];
  const stop = f.k.orchestrator.subscribe(e => {
    const signal = signalFromThreadEvent(e, { environmentId: 'test' });
    if (signal?.kind === 'ready') notified.push(signal.key);
  });
  assert.ok((await f.wait(id, null)).ok);
  assert.equal(f.summary(id).statusReason, 'turn:completed');
  assert.deepEqual(review().map(i => [i.id, i.snoozedUntil, i.createdAt]), [[first.id, later, first.createdAt]]);
  assert.ok(f.k.modules.inbox.unsnooze(first.id));
  assert.ok(f.k.modules.inbox.dismiss(first.id).ok);
  assert.ok((await f.wait(id, timer)).ok);
  f.advance(20000);
  assert.equal(f.summary(id).statusReason, 'turn:completed');
  assert.equal(f.reminders(id).length, 1);
  assert.deepEqual(review(), []);
  assert.deepEqual(notified, []);
  stop();
  (await f.send(id)).finishTurn();
  assert.equal(review().length, 1);
  assert.notEqual(review()[0]?.id, first.id);
});

it('FR-INB-10 已在设置前退出的会话不能成为等待目标', async t => {
  const f = await fixture(t);
  const id = await f.create();
  const target = await f.create();
  for (const reason of ['exited:0', 'killed:TERM']) {
    f.k.orchestrator.commit(target, [], { state: 'idle', reason });
    assert.equal((await f.wait(id, { kind: 'thread', threadId: target })).ok, false);
    assert.equal(f.summary(id).waitingFor, null);
  }
});
