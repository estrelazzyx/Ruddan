import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import type { ImRule, TriggerRule } from '@marina/contracts';
import { FakeSession } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';
import { ManualClock, minute, revision } from './trigger-fixture.ts';

const opus = { driverId: 'claude', model: 'claude-opus-5-5', effort: 'max' };
const astra = { driverId: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' };
const credentials = { secret: 'mock_header_123456', botToken: '8675309:mock_bot_123456' };

async function host(t: TestContext, efforts = ['codex', 'claude']) {
  const clock = new ManualClock();
  const f = await jobHost(t, { triggerClock: clock, imFetch: async () => Response.json({ ok: true }) }, [], efforts);
  const write = t.mock.method(FakeSession.prototype, 'write');
  const fields = { name: '交接测试', projectId: f.repo, environmentId: f.app.getStatus().environmentId };
  const bot: ImRule = { ...fields, ...opus, platform: 'telegram', chatIds: ['123'], senderIds: ['17'],
    approverIds: [], enabled: true, privacy: true, locale: 'zh' };
  const timer: TriggerRule = { ...fields, ...opus, prompt: '收集差异', precheckTimeoutMs: 2000,
    when: { kind: 'interval', minutes: 1, misfire: 'skip', maxCatchUp: 1 } };
  const save = (rule: TriggerRule) => f.call('trigger.save', { commandId: randomUUID(), rule });
  const bind = (binding: ImRule) => f.call('im.save', { commandId: randomUUID(), binding, credentials });
  return { f, bot, timer, clock, save, bind, writes: () => write.mock.calls.map(c => c.arguments[3]) };
}

it('机器人重启后沿用本机选定的 Opus 5.5 强度，聊天正文不能改写它', async t => {
  const { f, bot, bind, writes } = await host(t);
  const { binding } = await bind(bot);
  assert.equal(binding.effort, opus.effort);
  await f.restart();
  const saved = (await f.call('im.list', {})).bindings[0]!;
  assert.equal(saved.effort, opus.effort);
  const { url } = await f.app.listen(0);
  const response = await fetch(url + saved.callbackPath, {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': credentials.secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ update_id: 7, message: { from: { id: 17 }, chat: { id: 123 }, text: 'ruddan run effort=low' } }),
  });
  assert.equal(response.status, 200);
  await waitFor(() => writes().length === 1, '收到机器人任务');
  assert.equal(f.claude.sessions[0]?.input.model, opus.model);
  assert.equal(f.claude.sessions[0]?.input.mode, 'supervised');
  assert.deepEqual(writes(), [opus.effort]);
});

it('定时首轮和后续两位智能体分别使用最高、持续与程序默认，重启后互不继承', async t => {
  const { f, timer, save, clock, writes } = await host(t);
  const { trigger } = await save({ ...timer, steps: [
    { kind: 'agent', ...astra, prompt: '核实差异' },
    { kind: 'agent', driverId: 'claude', prompt: '归纳结论' },
  ] });
  assert.equal(trigger.enabled, false);
  await f.call('trigger.setEnabled', { ...revision(trigger), enabled: true });
  await f.restart();
  const stored = (await f.call('trigger.list', {})).rules[0]!;
  assert.equal(stored.effort, opus.effort);
  assert.deepEqual(stored.steps?.map(step => step.kind === 'agent' && step.effort), [astra.effort, undefined]);
  clock.advance(minute);
  await waitFor(() => f.app.ctx.triggers.repo.list('').runs[0]?.state === 'completed', '三个任务都已结束');
  assert.deepEqual(writes(), [opus.effort, astra.effort, undefined]);
  assert.deepEqual(f.claude.sessions.map(s => s.input.model), [opus.model, null]);
  assert.equal(f.codex.sessions[0]?.input.model, astra.model);
  const drop = (await f.call('trigger.list', {})).rules[0]!;
  await f.call('trigger.remove', revision(drop));
  const past = (await f.call('trigger.list', {})).runs[0]!;
  assert.deepEqual(past.flow?.trace.map(s => [s.driverId, s.model, s.effort]),
    [[opus.driverId, opus.model, opus.effort], [astra.driverId, astra.model, astra.effort], ['claude', undefined, undefined]]);
});

it('驱动未报告能力时不接受强度，旧版未填强度的配置仍可保存', async t => {
  const { bot, timer, bind, save } = await host(t, []);
  await assert.rejects(bind(bot), { code: 'unsupported' });
  await assert.rejects(save(timer), { code: 'unsupported' });
  assert.equal((await bind({ ...bot, effort: undefined })).binding.effort, undefined);
  assert.equal((await save({ ...timer, effort: undefined })).trigger.effort, undefined);
});

it('不支持的模型与强度组合在保存前拒绝，后续步骤同样检查且不创建对话', async t => {
  const { f, bot, timer, bind, save, writes } = await host(t);
  for (const choice of [
    { ...opus, model: 'custom' }, { ...opus, effort: 'persistent' },
    { ...astra, model: 'gpt-5.5' }, { ...astra, model: undefined },
  ]) {
    await assert.rejects(bind({ ...bot, ...choice }), { code: 'unsupported' });
    await assert.rejects(save({ ...timer, ...choice }), { code: 'unsupported' });
    await assert.rejects(save({ ...timer, steps: [{ kind: 'agent', ...choice, prompt: '复核' }] }), { code: 'unsupported' });
  }
  assert.deepEqual((await f.call('trigger.list', {})).rules, []);
  assert.deepEqual((await f.call('im.list', {})).bindings, []);
  assert.deepEqual(writes(), []);
});
