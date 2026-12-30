import assert from 'node:assert/strict';
import { it } from 'node:test';
import { waitFor } from './helpers.ts';
import { epoch, minute, triggerHost } from './trigger-fixture.ts';

it('FR-ORG-05 已入队但还没有开始时重启，未投递项和停机期间的新时刻共用补跑上限', async t => {
  const { f, save, set, clock, list, settled } = await triggerHost(t);
  for (const misfire of ['skip', 'runOnce', 'catchUp'] as const) {
    await set(await save({ name: misfire, when: { kind: 'interval', minutes: 5, misfire, maxCatchUp: 2 } }), true);
  }
  clock.advance(5 * minute);
  assert.deepEqual(list().runs.map(r => r.state), ['queued', 'queued', 'queued']);
  // 入队与游标已提交，调度器还没开始执行。模拟主机关机到第 18 分钟。
  clock.time += 13 * minute;
  await f.restart();
  await settled();
  const sent = list().runs.filter(r => r.threadId);
  assert.deepEqual(sent.filter(r => r.name === 'skip'), []);
  assert.deepEqual(sent.filter(r => r.name === 'runOnce').map(r => r.scheduledAt), [epoch + 15 * minute]);
  assert.deepEqual(sent.filter(r => r.name === 'catchUp').map(r => r.scheduledAt), [epoch + 15 * minute, epoch + 10 * minute]);
  assert.equal(f.claude.sessions.length, 3);
  assert.ok(list().rules.every(r => r.nextAt === epoch + 20 * minute));
});

it('FR-ORG-05 下次尚未到点，重启也会按 skip 处理已超时的旧队列', async t => {
  const { f, save, set, clock, list, settled } = await triggerHost(t);
  await set(await save({ when: { kind: 'interval', minutes: 60, misfire: 'skip', maxCatchUp: 2 } }), true);
  clock.advance(60 * minute);
  clock.time += 2 * minute;
  await f.restart();
  await settled();
  assert.equal(list().runs[0]?.state, 'skipped');
  assert.equal(list().rules[0]?.nextAt, epoch + 120 * minute);
  assert.equal(f.claude.sessions.length, 0);
});

it('FR-ORG-05 重启有发送回执时从首轮事实恢复，只有创建回执的任务标为待核实，绝不重发', async t => {
  const { f, save, set, clock, list, settled } = await triggerHost(t);
  await set(await save(), true);
  clock.advance(minute);
  await settled();
  const first = list().runs[0]!;
  assert.equal(first.state, 'completed');
  assert.equal(f.claude.sessions.length, 1);
  const db = f.app.orchestrator.store.db.raw;
  // 用临时库模拟持久化副本滞后于内核：一条已发但未更新状态，另一条只建好了对话。
  db.prepare("UPDATE trigger_runs SET state='checking',cursor=0 WHERE id=?").run(first.id);
  const thread = await f.create();
  clock.advance(minute);
  const second = list().runs[0]!;
  assert.equal(second.state, 'queued');
  db.prepare("UPDATE trigger_runs SET state='checking',threadId=? WHERE id=?").run(thread.id, second.id);
  const commandId = 'rd-trigger-create-' + second.id;
  db.prepare('INSERT INTO command_receipts VALUES(?,?)').run(commandId, JSON.stringify({ commandId, ok: true, threadId: thread.id }));
  await f.restart();
  const runs = list().runs;
  assert.deepEqual(runs.map(r => r.state), ['unconfirmed', 'completed']);
  assert.equal(runs[0]?.threadId, thread.id);
  assert.equal(f.claude.sessions.length, 1);
  assert.equal(f.app.orchestrator.listThreads().length, 2);
});

it('FR-ORG-06 急增时按规则拒收多余事件，停用取消未派发项，保留的其他来源继续投递', async t => {
  const { f, set, save, list, settled } = await triggerHost(t);
  const when = { kind: 'webhook', signed: false, ratePerMinute: 60 } as const;
  const one = await set(await save({ when }), true);
  const two = await set(await save({ when, driverId: 'codex' }), true);
  const receive = (rule: typeof one, event: string) => f.app.ctx.triggers.receive(rule.hookPath!.split('/').pop()!, rule.revision,
    { headers: { 'x-ruddan-event-id': event }, body: Buffer.from('sample') });
  for (let n = 0; n < 12; n++) assert.equal(receive(one, String(n)), 202);
  assert.equal(receive(one, 'pending'), 503);
  assert.equal(receive(two, 'pending'), 202);
  const paused = await set(one, false);
  assert.equal(list().runs.filter(r => r.state === 'cancelled').length, 12);
  assert.equal(receive(one, 'pending'), 404);
  const again = await set(paused, true);
  assert.equal(receive(again, 'pending'), 202);
  assert.equal(receive(again, 'pending'), 200);
  await settled();
  assert.equal(f.claude.sessions.length, 1);
  assert.equal(f.codex.sessions.length, 1);
  const db = f.app.orchestrator.store.db.raw;
  assert.equal(db.prepare('SELECT count(*) n FROM trigger_runs WHERE content IS NOT NULL').get()?.n, 0);
});

it('FR-ORG-05 两个预检同时超时，不阻塞后面的独立任务，迟到结果不建对话', async t => {
  const { f, set, save, list, clock } = await triggerHost(t);
  const paths = f.app.ctx.providerPaths;
  const original = paths.resolve.bind(paths);
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const probe = t.mock.method(paths, 'resolve', async (args: string[]) => {
    if (args[0] === 'claude') await gate;
    return original(args);
  });
  await set(await save({ name: '等待一' }), true);
  await set(await save({ name: '等待二' }), true);
  await set(await save({ name: '独立', driverId: 'codex' }), true);
  try {
    clock.advance(minute);
    await waitFor(() => probe.mock.callCount() >= 2, '两次等待');
    clock.advance(1500);
    assert.equal(list().runs.filter(r => r.state === 'timeout').length, 2);
    await waitFor(() => list().runs.some(r => r.name === '独立' && r.state === 'completed'), '其他任务执行', 3000);
  } finally { release(); }
  assert.equal(f.claude.sessions.length, 0);
  assert.equal(f.codex.sessions.length, 1);
});
