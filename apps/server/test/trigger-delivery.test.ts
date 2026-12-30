import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { signWebhook } from '@marina/trigger-core';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';
import { minute, triggerHost } from './trigger-fixture.ts';

const agent = { kind: 'agent', driverId: 'codex', prompt: '仅限已确认成功的下一步' } as const;
type Outcome = 'unconfirmed' | 'rejected' | 'failed' | 'completed' | 'pending';
function simulate(t: TestContext, selected: number, outcome: Outcome) {
  const start = FakeAdapter.prototype.startSession;
  let starts = 0, writes = 0;
  t.mock.method(FakeAdapter.prototype, 'startSession', function (this: FakeAdapter, ...args: Parameters<typeof start>) {
    const session = start.apply(this, args);
    if (++starts === selected) Object.assign(session, {
      async writeWithReceipt(text: string) {
        writes++;
        if (outcome === 'completed') session.write(text);
        if (outcome === 'pending') return new Promise<never>(() => {});
        if (outcome === 'rejected') throw new Error('transport closed before receipt');
        return { state: outcome === 'failed' ? 'failed' : 'unconfirmed', detail: '模拟投递结果' };
      },
    });
    return session;
  });
  return { starts: () => starts, writes: () => writes };
}

for (const outcome of ['unconfirmed', 'rejected', 'failed'] as const) {
  it('FR-ORG-05/09 定时流程的首轮投递 ' + outcome + '，不挂在执行中，不续派，重启不重发', async t => {
    const probe = simulate(t, 1, outcome);
    const { clock, save, set, list, f } = await triggerHost(t);
    await set(await save({ steps: [agent] }), true);
    clock.advance(minute);
    await waitFor(() => probe.writes() === 1, '首次写入');
    const first = list().runs[0]!;
    await waitFor(() => f.events(first.threadId!).some(e => e.type === 'message.delivery'), '投递回执');
    await tick();
    const state = outcome === 'failed' ? 'failed' : 'unconfirmed';
    assert.equal(list().runs[0]!.state, state);
    assert.equal(f.app.ctx.triggers.repo.full(first.ruleId), false);
    await f.restart();
    await tick();
    assert.equal(list().runs[0]!.state, state);
    assert.equal(list().runs.length, 1);
    assert.equal(probe.starts(), 1);
    assert.equal(probe.writes(), 1);
  });
}

it('FR-ORG-06/09 已接收的 Webhook 在第二步回执丢失时保留第一步结果，事件重投和重启不再派活', async t => {
  const probe = simulate(t, 2, 'unconfirmed');
  const { clock, save, set, list, f } = await triggerHost(t);
  const secret = randomUUID();
  const rule = await set(await save({ when: { kind: 'webhook', signed: true, ratePerMinute: 6 },
    steps: [agent, agent] }, secret), true);
  const body = JSON.stringify({ text: '例行报告' });
  const post = async (url: string) => {
    const at = String(clock.now());
    const res = await fetch(url + rule.hookPath!, { method: 'POST', body, headers: {
      'x-ruddan-signature': signWebhook(Buffer.from(secret), at, Buffer.from(body)),
      'x-ruddan-timestamp': at, 'x-ruddan-event-id': 'one-external-event',
    } });
    await res.text();
    return res.status;
  };
  const { url } = await f.app.listen(0);
  assert.equal(await post(url), 202);
  await waitFor(() => probe.writes() === 1, '已尝试写入下一位智能体');
  assert.equal(await post(url), 200);
  await tick();
  const root = list().runs[0]!;
  assert.equal(root.state, 'unconfirmed');
  assert.equal(root.flow?.trace[0]?.state, 'completed');
  assert.equal(root.flow?.trace[1]?.state, 'unconfirmed');
  clock.advance(11 * minute);
  f.app.ctx.triggers.repo.prune(clock.now());
  await f.restart();
  assert.equal(await post((await f.app.listen(0)).url), 200);
  await tick();
  assert.equal(list().runs[0]!.id, root.id);
  assert.equal(list().runs[0]!.state, 'unconfirmed');
  assert.equal(probe.starts(), 2);
  assert.equal(probe.writes(), 1);
});

it('FR-ORG-09 已完成的首轮不因迟到的未知回执重新启动，下一步只发生一次', async t => {
  const probe = simulate(t, 1, 'completed');
  const { clock, save, set, list, f } = await triggerHost(t);
  await set(await save({ steps: [agent] }), true);
  clock.advance(minute);
  await waitFor(() => list().runs[0]?.state === 'completed', '流程结束');
  await f.restart();
  await tick();
  assert.equal(list().runs[0]?.state, 'completed');
  assert.equal(probe.starts(), 2);
  assert.equal(probe.writes(), 1);
});

it('FR-ORG-05 投递尚在等待回执时重启，不将尝试过的写入重新排队', async t => {
  const probe = simulate(t, 1, 'pending');
  const { clock, save, set, list, f } = await triggerHost(t);
  await set(await save({ steps: [agent] }), true);
  clock.advance(minute);
  await waitFor(() => probe.writes() === 1, '已交驱动');
  const root = list().runs[0]!.id;
  await f.restart();
  await tick();
  assert.equal(list().runs[0]?.id, root);
  assert.equal(list().runs[0]?.state, 'unconfirmed');
  await f.restart();
  await tick();
  assert.equal(probe.writes(), 1);
  assert.equal(probe.starts(), 1);
  assert.equal(list().runs[0]?.state, 'unconfirmed');
});

it('FR-ORG-05 旧记录越过投递回执的游标，恢复仍能识别首轮未确认', async t => {
  const probe = simulate(t, 1, 'unconfirmed');
  const { clock, save, set, list, f } = await triggerHost(t);
  await set(await save(), true);
  clock.advance(minute);
  await waitFor(() => probe.writes() === 1, '已写入');
  const original = list().runs[0]!;
  await waitFor(() => f.events(original.threadId!).some(e => e.type === 'message.delivery'), '有投递回执');
  await tick();
  const db = f.app.orchestrator.store.db.raw;
  const cursor = f.app.orchestrator.getThread(original.threadId!)!.lastSeq;
  db.prepare("UPDATE trigger_runs SET cursor=?,state='running' WHERE id=?").run(cursor, original.id);
  await f.restart();
  assert.equal(list().runs[0]?.state, 'unconfirmed');
  assert.equal(probe.writes(), 1);
  assert.equal(probe.starts(), 1);
});

it('FR-ORG-05/09 程序路径仍在预检时关闭，恢复后只派发一次，旧预检迟到不产生空对话', async t => {
  const { clock, save, set, list, f } = await triggerHost(t);
  await set(await save({ steps: [agent] }), true);
  const paused = f.pauseNextLaunch();
  try {
    clock.advance(minute);
    await waitFor(paused.entered, '程序路径预检');
    const initial = list().runs[0]!;
    assert.equal(initial.state, 'checking');
    assert.equal(initial.threadId, null);
    await f.restart();
    await waitFor(() => list().runs[0]?.state === 'completed', '两步执行完毕');
    assert.equal(list().runs[0]?.id, initial.id);
  } finally {
    paused.release();
  }
  await tick();
  await f.restart();
  assert.equal(f.app.orchestrator.listThreads().length, 2);
  assert.equal(f.claude.sessions.length, 1);
  assert.equal(f.codex.sessions.length, 1);
  assert.equal(list().runs[0]?.state, 'completed');
});

it('FR-ORG-05/09 每次新建对话首次对外可见时，同一步的消息与回执已经落盘', async t => {
  const { clock, save, set, settled, f } = await triggerHost(t);
  const core = f.app.orchestrator;
  const saved: boolean[] = [];
  const unsubscribe = core.subscribe(({ threadId, payload }) => {
    if (payload.type !== 'notice' || payload.source?.origin !== 'schedule') return;
    const id = core.store.db.raw.prepare('SELECT id FROM trigger_runs WHERE threadId=?').get(threadId)?.id;
    const command = 'rd-trigger-send-' + id;
    saved.push(!!id && !!core.store.getReceipt(command)?.ok &&
      f.events(threadId).some(e => e.type === 'user.message' && e.messageId === command));
  });
  t.after(unsubscribe);
  await set(await save({ steps: [agent] }), true);
  clock.advance(minute);
  await settled();
  assert.deepEqual(saved, [true, true]);
  await f.restart();
  assert.equal(f.claude.sessions.length, 1);
  assert.equal(f.codex.sessions.length, 1);
});

it('FR-ORG-06 Webhook 首条消息的回执写盘失败时，不留下空对话或已启动的智能体', async t => {
  const { save, set, list, settled, f } = await triggerHost(t);
  const item = await set(await save({ when: {kind:'webhook',signed:false,ratePerMinute:6} }), true);
  const db = f.app.orchestrator.store.db.raw;
  db.exec(`CREATE TEMP TRIGGER refuse_send BEFORE INSERT ON command_receipts
    WHEN NEW.command_id LIKE 'rd-trigger-send-%' BEGIN SELECT RAISE(ABORT, '模拟写入中断'); END`);
  const receive = () => f.app.ctx.triggers.receive(item.hookPath!.split('/').pop()!, item.revision,
    {headers: {'x-ruddan-event-id': 'one-hook'}, body: Buffer.from('test')});
  assert.equal(receive(), 202);
  await settled();
  const run = list().runs[0]!;
  assert.equal(run.state, 'failed');
  assert.equal(run.threadId, null);
  assert.equal(f.app.orchestrator.store.getReceipt('rd-trigger-create-' + run.id), null);
  assert.equal(f.app.orchestrator.listThreads().length, 0);
  await f.restart();
  assert.equal(receive(), 200);
  await tick();
  assert.equal(f.app.orchestrator.listThreads().length, 0);
  assert.equal(f.claude.sessions.length, 0);
});
