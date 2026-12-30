import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DelegationTask } from '@marina/contracts';
import { FakeSession } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';

type Host = Awaited<ReturnType<typeof jobHost>>;
const read = (host: Host, parent: string) => host.app.orchestrator.delegation!.list(parent).tasks;

async function settle(host: Host, task: DelegationTask, state: DelegationTask['state']) {
  const selected = () => read(host, task.parentThreadId).find(t => t.taskId === task.taskId)!;
  await waitFor(() => selected().state === state, state);
  return selected();
}

it('FR-ORG-01/02 · 同名委派按任务核对启动模型、实际写入的强度和重启后的父子记录', async t => {
  const host = await jobHost(t, {}, [], ['claude', 'codex']);
  const parent = await host.create();
  const writer = t.mock.method(FakeSession.prototype, 'write');
  const create = async (driverId: string, model: string, effort: string) => {
    if (driverId === 'codex') Object.assign(host.app.orchestrator.capabilities(driverId)!, { supportsTurnModel: true });
    const input = { threadId: parent.id, title: '复核', prompt: '任务 ' + driverId, commandId: randomUUID(), driverId, model, effort };
    const task = await settle(host, (await host.call('delegation.create', input)).task, 'completed');
    const child = host.app.orchestrator.getThread(task.childThreadId!)!;
    assert.deepEqual([child.model, child.effort, child.mode], [model, effort, 'supervised']);
    const session = driverId === 'codex' ? host.codex.sessions[0]! : host.claude.sessions[0]!;
    assert.equal(session.input.model, model);
    const args = writer.mock.calls.at(-1)!.arguments;
    assert.deepEqual([args[0], args[2], args[3]], [input.prompt, driverId === 'codex' ? model : undefined, effort]);
    assert.equal((await host.call('delegation.create', input)).task.taskId, task.taskId);
    await assert.rejects(host.call('delegation.create', { ...input, effort: 'low' }), { code: 'conflict' });
    return { input, task };
  };
  const rows = [await create('codex', 'gpt-6.3-astra', 'persistent'), await create('claude', 'claude-sonnet-5-6', 'max')];
  assert.notEqual(rows[0]!.task.childThreadId, rows[1]!.task.childThreadId);
  assert.equal(host.app.orchestrator.getThread(parent.id)!.effort, undefined);
  await host.restart();
  for (const { input, task } of rows) {
    const found = read(host, parent.id).find(row => row.taskId === task.taskId)!;
    assert.deepEqual([found.driverId, found.model, found.effort], [input.driverId, input.model, input.effort]);
    const child = (await host.call('delegation.list', { threadId: task.childThreadId! })).parent;
    assert.deepEqual(child, found);
    assert.equal((await host.call('delegation.create', input)).task.taskId, task.taskId);
  }
  assert.equal(writer.mock.calls.length, 2);
});

it('FR-ORG-01/10 · 恢复后重试锁定原模型与强度，能力失效或试图改选都不消耗尝试', async t => {
  const host = await jobHost(t, {}, [], ['codex']);
  const { id: threadId } = await host.create();
  const caps = host.app.orchestrator.capabilities('codex')!;
  Object.assign(caps, { supportsTurnModel: true });
  const writer = t.mock.method(FakeSession.prototype, 'write');
  const input = { threadId, driverId: 'codex', model: 'gpt-5.5', effort: 'xhigh', commandId: randomUUID(), prompt: '再次复核' };
  host.codex.failNextSpawn = true;
  const failed = await settle(host, (await host.call('delegation.create', input)).task, 'failed');
  const control = { threadId, taskId: failed.taskId, attemptId: failed.attempts[0]!.id, action: 'retry' as const, commandId: randomUUID() };
  await host.restart();
  for (const override of [{ model: 'gpt-6.3-astra' }, { effort: 'high' }]) {
    await assert.rejects(host.raw('delegation.control', { ...control, ...override }), { code: 'invalid_params' });
  }
  Object.assign(caps, { supportsTurnEffort: false });
  await assert.rejects(host.call('delegation.control', control), { code: 'unsupported' });
  assert.equal(read(host, threadId)[0]!.attempts.length, 1);
  assert.equal(writer.mock.calls.length, 0);
  Object.assign(caps, { supportsTurnEffort: true });
  const task = await settle(host, (await host.call('delegation.control', control)).task, 'completed');
  assert.equal(task.childThreadId, failed.childThreadId);
  assert.deepEqual(task.attempts.map(a => a.state), ['failed', 'completed']);
  assert.deepEqual(writer.mock.calls.map(c => c.arguments.slice(2, 4)), [['gpt-5.5', 'xhigh']]);
  assert.equal((await host.call('delegation.control', control)).task.attempts.length, 2);
});

it('FR-ORG-01 · 无能力、未知型号或不支持的档位在登记前拒绝，旧请求仍可按程序默认启动', async t => {
  const host = await jobHost(t);
  const { id: threadId } = await host.create();
  const input = { threadId, driverId: 'codex', prompt: '原请求', commandId: randomUUID() };
  const tryChoice = (driverId: string, model: string | undefined, effort: unknown) =>
    host.raw('delegation.create', { ...input, driverId, model, effort });
  await assert.rejects(tryChoice('codex', 'gpt-5.5', 'low'), { code: 'unsupported' });
  for (const driver of ['claude', 'codex']) Object.assign(host.app.orchestrator.capabilities(driver)!, { supportsTurnEffort: true });
  for (const effort of [null, {}, '', 0, 'x'.repeat(100)]) {
    await assert.rejects(tryChoice('codex', 'gpt-5.5', effort), { code: 'invalid_params' });
  }
  for (const [driver, model, level] of [
    ['codex', undefined, 'max'], ['codex', 'gpt-5.5', 'max'], ['codex', 'new-model', 'low'],
    ['claude', 'claude-sonnet-4-6', 'xhigh'], ['claude', 'unknown', 'max'], ['claude', 'opus', 'persistent'],
  ] as const) await assert.rejects(tryChoice(driver, model, level), { code: 'unsupported' });
  assert.equal(read(host, threadId).length, 0);
  assert.equal(host.codex.sessions.length + host.claude.sessions.length, 0);
  const task = await settle(host, (await host.call('delegation.create', input)).task, 'completed');
  assert.equal(task.effort, null);
  assert.equal((await host.call('delegation.create', input)).task.taskId, task.taskId);
  const onDefault = await host.call('delegation.create', { ...input, commandId: randomUUID(), driverId: 'claude', effort: 'high' });
  assert.equal((await settle(host, onDefault.task, 'completed')).effort, 'high');
});
