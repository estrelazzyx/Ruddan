import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import type { TriggerRule, TriggerWhen } from '@marina/contracts';
import { due, preview } from '../src/triggers/rules.ts';
import { waitFor } from './helpers.ts';
import { local } from './provider-fixture.ts';
import { epoch, minute, revision, triggerHost } from './trigger-fixture.ts';

it('FR-ORG-05/06 服务端任务的投递编号与普通对话的用户命令分开', async t => {
  const { f } = await triggerHost(t);
  const { id: threadId } = await f.create();
  for (const id of ['rd-trigger-create-example', 'rd-trigger-send-example']) {
    await assert.rejects(f.raw('thread.create', { commandId: id, driverId: 'claude', command: ['claude'], projectRoot: f.repo }), /保留/);
    await assert.rejects(f.raw('thread.send', { threadId, clientMessageId: id, text: '检查' }), /保留/);
    await assert.rejects(f.raw('thread.switchProvider', { threadId, clientMessageId: id, text: '检查' }), /保留/);
  }
  assert.equal(f.app.orchestrator.listThreads().length, 1);
  assert.equal(f.claude.sessions.length, 0);
});

it('FR-ORG-05 只允许本机显式配置，保存停用，重试不重复，跨环境或未知参数不能降级执行', async t => {
  const { f, rule, clock, set, list } = await triggerHost(t);
  for (const action of ['list','save','preview','setEnabled','remove']) {
    await assert.rejects(f.raw('trigger.' + action, {}, { ...local, sessionId: 'remote' }), { code: 'permission_denied' });
    await assert.rejects(f.raw('trigger.' + action, {}, { ...local, restrictToThread: 'guest' }), { code: 'permission_denied' });
  }
  const params = { commandId: randomUUID(), rule };
  for (const change of [{ environmentId: 'other' }, { projectId: f.dir }, { mode: 'fullAccess' }, { enabled: true },
    { driverId: 'absent' }, { command: ['other'] }, { providerInstanceId: 'other' }, { prompt: '    ' },
    { precheckTimeoutMs: 0 }, { when: { ...rule.when, minutes: 0 } }, { when: { ...rule.when, maxCatchUp: 11 } }]) {
    await assert.rejects(f.raw('trigger.save', { ...params, rule: { ...rule, ...change } }));
  }
  const { trigger } = await f.call('trigger.save', params);
  assert.equal(trigger.enabled, false);
  assert.equal(trigger.nextAt, null);
  assert.equal((await f.call('trigger.save', params)).trigger.id, trigger.id);
  await assert.rejects(f.call('trigger.save', { ...params, rule: { ...rule, name: '其他' } }), { code: 'conflict' });
  clock.advance(100 * minute);
  assert.deepEqual(list().runs, []);
  assert.equal(clock.alarms.size, 0);
  const started = await set(trigger, true);
  assert.equal(started.nextAt, clock.now() + minute);
  await assert.rejects(set(trigger, false), { code: 'conflict' });
  await assert.rejects(f.call('trigger.remove', revision(trigger)), { code: 'conflict' });
  await assert.rejects(f.call('trigger.save', params), { code: 'conflict' });
  const updated = await f.call('trigger.save', { ...params, commandId: randomUUID(), edit: revision(started) });
  assert.equal(updated.trigger.enabled, false);
  assert.equal(clock.alarms.size, 0);
  await f.call('trigger.remove', revision(updated.trigger));
  assert.deepEqual(list().rules, []);
});

it('FR-ORG-05/08 发至指定项目和模型，监督模式只能由人答复，不允许扩大到其他账号或改写首轮结果', async t => {
  const { clock, f, list, save, set } = await triggerHost(t);
  const active = await set(await save({ prompt: 'ask-permission' }), true);
  clock.advance(minute - 1);
  assert.equal(list().runs.length, 0);
  clock.advance(1);
  await waitFor(() => list().runs[0]?.state === 'waiting', '出现审批');
  const run = list().runs[0]!;
  const threadId = run.threadId!;
  const thread = f.app.orchestrator.getThread(threadId)!;
  assert.equal(thread.mode, 'supervised');
  assert.equal(thread.projectId, f.repo);
  assert.equal(thread.model, 'test-model');
  assert.equal(thread.driverId, 'claude');
  assert.equal(f.codex.sessions.length, 0);
  assert.equal(run.scheduledAt, epoch + minute);
  assert.equal(list().rules[0]?.nextAt, epoch + 2 * minute);
  assert.ok(f.events(threadId).some(e => e.type === 'notice' && e.source?.origin === 'schedule' && !e.source.external));
  const session = f.claude.sessions[0]!;
  assert.deepEqual(session.received, ['write:ask-permission']);
  await assert.rejects(f.call('thread.setMode', { threadId, mode: 'fullAccess' }), { code: 'permission_denied' });
  assert.equal((await f.call('delegation.list', { threadId })).createBlocked, 'trigger');
  await assert.rejects(f.call('delegation.create', { threadId, commandId: randomUUID(), driverId: 'codex',
    prompt: '其他账号' }), { code: 'permission_denied' });
  await set(active, false);
  const item = f.app.orchestrator.store.listOpenInboxItems(threadId)[0]!;
  await f.call('inbox.resolve', { itemId: item.id, response: { optionId: 'allow' } });
  await waitFor(() => session.received.length === 2, '收到人工答复');
  session.finishTurn();
  await waitFor(() => list().runs[0]?.state === 'completed', '任务结束');
  await f.call('thread.send', { threadId, text: 'fail', clientMessageId: randomUUID() });
  await waitFor(() => session.received.includes('write:fail'), '机主追加的第二轮');
  assert.equal(list().runs[0]?.state, 'completed');
  assert.equal(clock.alarms.size, 0);
});

it('FR-ORG-05 时区预览、坏表达式、长期休眠补最近几次，不会撞上逐次枚举上限', async t => {
  const { f, rule } = await triggerHost(t);
  const cron = { kind: 'cron', timeZone: 'Asia/Shanghai', expression: '5 16 * * 1-5', misfire: 'catchUp', maxCatchUp: 3 } as const;
  const { times } = await f.call('trigger.preview', { when: cron });
  assert.deepEqual(times, [0,1,2].map(n => epoch + n * 86400000 + 5 * minute));
  for (const change of [{ expression: '60 99 * * *' }, { timeZone: 'No/Zone' }, { expression: '0 0 30 2 *' }]) {
    await assert.rejects(f.call('trigger.preview', { when: { ...cron, ...change } }), { code: 'invalid_params' });
  }
  const now = epoch + 40000 * minute + 100;
  for (const when of [{ ...cron, expression: '* * * * *' }, { ...rule.when, misfire: 'catchUp' }] as TriggerWhen[]) {
    const r = due('r', { ...rule, when }, epoch, now);
    assert.equal(r.nextAt, now - 100 + minute);
    assert.deepEqual(r.runs.map(run => run.scheduledAt), [now - 2 * minute - 100, now - minute - 100, now - 100]);
  }
  const spring = { ...cron, timeZone: 'America/New_York', expression: '30 2 * * *' };
  assert.deepEqual(preview(spring, Date.parse('2025-03-08T00:00Z')).map(n => new Date(n).toISOString().slice(0,16)),
    ['2025-03-08T07:30','2025-03-10T06:30','2025-03-11T06:30']);
});

it('FR-ORG-05 重启时跳过、合并、限量补跑，第二次重启不重复投递', async t => {
  const { f, clock, save, set, list, settled } = await triggerHost(t);
  for (const misfire of ['skip','runOnce','catchUp'] as const) {
    const when: TriggerRule['when'] = { kind: 'cron', timeZone: 'UTC', expression: '*/10 * * * *', misfire, maxCatchUp: 2 };
    await set(await save({ name: misfire, when }), true);
  }
  clock.time += 52 * minute;
  await f.restart();
  await settled();
  const runs = list().runs;
  assert.deepEqual(runs.filter(r => r.name === 'skip').map(r => r.state), ['skipped']);
  assert.deepEqual(runs.filter(r => r.name === 'runOnce').map(r => r.scheduledAt), [epoch + 50 * minute]);
  assert.deepEqual(runs.filter(r => r.name === 'catchUp').map(r => r.scheduledAt), [epoch + 50 * minute, epoch + 40 * minute]);
  assert.ok(runs.filter(r => r.name !== 'skip').every(r => r.state === 'completed'));
  assert.equal(f.claude.sessions.length, 3);
  assert.ok(list().rules.every(r => r.nextAt === epoch + 60 * minute));
  await f.restart();
  assert.deepEqual(list().runs, runs);
  assert.equal(f.claude.sessions.length, 3);
});

it('FR-ORG-05 预检超时或停用后，迟到的程序解析不能留下对话、启动或覆盖其他规则', async t => {
  const { f, clock, save, set, list } = await triggerHost(t);
  for (const cancel of [false, true]) {
    const item = await set(await save(), true);
    const probe = f.pauseNextLaunch();
    clock.advance(minute);
    try {
      await waitFor(probe.entered, '等待程序路径');
      if (cancel) await set(item, false);
      else clock.advance(1500);
      assert.equal(list().runs[0]?.state, cancel ? 'cancelled' : 'timeout');
    } finally { probe.release(); }
    if (!cancel) await set(item, false);
  }
  await set(await save({ name: '正常对照', driverId: 'codex' }), true);
  clock.advance(minute);
  await waitFor(() => list().runs[0]?.state === 'completed', '其他任务继续执行');
  assert.equal(f.app.orchestrator.listThreads().length, 1);
  assert.equal(f.claude.sessions.length, 0);
  assert.equal(f.codex.sessions.length, 1);
});

it('FR-ORG-08 启用中的账号不可改删，暂停后移除，重新启用不允许回退默认账号', async t => {
  const { f, set, save } = await triggerHost(t);
  const config = { label: '本机测试', driverId: 'claude', program: process.execPath, dataDir: null, args: [], env: {},
    maxConcurrentTurns: 1 };
  const { instance } = await f.call('provider.saveInstance', { config });
  const version = { id: instance.id, expectedUpdatedAt: instance.updatedAt };
  const active = await set(await save({ providerInstanceId: instance.id }), true);
  await f.restart();
  const listing = (await f.call('provider.instanceSettings', {})).instances;
  assert.equal(listing.find(i => i.id === instance.id)?.usedByTrigger, true);
  await assert.rejects(f.call('provider.removeInstance', version), { code: 'conflict' });
  await assert.rejects(f.call('provider.saveInstance', { ...version, config }), { code: 'conflict' });
  const paused = await set(active, false);
  await f.call('provider.removeInstance', version);
  await assert.rejects(set(paused, true), { code: 'not_found' });
  assert.equal(f.claude.sessions.length, 0);
});
