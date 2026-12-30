import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { it, type TestContext } from 'node:test';
import type { DelegationTask, LinkRequest } from '@marina/contracts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';
import { local } from './provider-fixture.ts';

const fresh = () => randomUUID().replaceAll('-', '');
const controller = { ...local, sessionId: 'test-device', scopes: ['thread:read','thread:write','terminal:operate'] as const };
const viewer = { ...controller, scopes: ['thread:read'] as const };

async function pair(t: TestContext) {
  const a = await jobHost(t);
  const b = await jobHost(t, {}, [], ['codex']);
  const parent = await a.create();
  const target = await b.create();
  const id = fresh();
  const environmentId = b.app.ctx.getStatus().environmentId;
  const reserve = { id, threadId: parent.id, action: 'reserve' as const, environmentId, targetThreadId: target.id };
  const lookup = { id, threadId: target.id, environmentId, action: 'check' as const };
  const input = { threadId: target.id, commandId: 'rd-linked-' + id, driverId: 'codex', title: '仅供目标核对',
    model: 'gpt-5.5', effort: 'high', prompt: 'hang', linked: { environmentId, projectId: b.repo } };
  const issue = (data = input) => b.call('delegation.create', data, controller);
  const inspect = () => b.call('delegation.lookupLink', lookup, controller);
  const source = () => a.call('delegation.list', { threadId: parent.id });
  const rows = () => b.app.orchestrator.delegation!.list(target.id).tasks;
  const expect = async (state: DelegationTask['state']) => {
    await waitFor(() => rows()[0]?.state === state, '目标状态 ' + state);
    return rows()[0]!;
  };
  return { a, b, parent, target, id, reserve, lookup, input, issue, source, inspect, rows, expect };
}

it('FR-ORG-01/03 · 两端都需授权，项目、环境或会话不符不发送，来源不保存远端正文与路径', async t => {
  const f = await pair(t);
  const { a, b, parent, target, reserve, lookup, input } = f;
  for (const conn of [viewer, { ...controller, scopes: ['thread:read','thread:write'] as const },
    { ...controller, restrictToThread: parent.id }]) {
    await assert.rejects(a.call('delegation.link', reserve, conn), { code: 'permission_denied' });
  }
  await assert.rejects(a.raw('delegation.link', { ...reserve, prompt: '不得落入源主机' }), { code: 'invalid_params' });
  await assert.rejects(a.call('delegation.link', { ...reserve, environmentId: parent.environmentId }), { code: 'invalid_params' });
  assert.deepEqual((await f.source()).links, []);
  const saved = await a.call('delegation.link', reserve);
  assert.equal(saved.fresh, true);
  assert.equal((await a.call('delegation.link', reserve)).fresh, false);
  assert.equal((await a.call('delegation.list', { threadId: parent.id }, viewer)).links, undefined);
  await assert.rejects(a.call('delegation.link', { ...reserve, targetThreadId: randomUUID() }), { code: 'conflict' });
  await assert.rejects(b.call('delegation.lookupLink', lookup, viewer), { code: 'permission_denied' });
  await assert.rejects(b.call('delegation.lookupLink', lookup, local), { code: 'permission_denied' });
  await assert.rejects(b.call('delegation.create', input, local), { code: 'permission_denied' });
  await assert.rejects(b.call('delegation.create', input, viewer), { code: 'permission_denied' });
  await assert.rejects(b.call('delegation.create', { ...input, linked: undefined }, controller), { code: 'invalid_params' });
  await assert.rejects(f.issue({ ...input, linked: { ...input.linked, environmentId: parent.environmentId } }), { code: 'conflict' });
  await assert.rejects(f.issue({ ...input, linked: { ...input.linked, projectId: a.repo } }), { code: 'conflict' });
  assert.equal(f.rows().length, 0);
  assert.deepEqual(await f.inspect(), { state: 'missing' });
  const received = (await f.issue()).task;
  const task = await f.expect('running');
  assert.equal((await f.issue()).task.taskId, received.taskId);
  const actual = b.app.orchestrator.getThread(task.childThreadId!)!;
  assert.deepEqual([actual.projectId, actual.mode, actual.effort], [target.projectId, 'supervised', 'high']);
  assert.equal(b.codex.sessions.length, 1);
  assert.equal(a.codex.sessions.length + a.claude.sessions.length, 0);
  const raw = JSON.stringify(await f.source()) + JSON.stringify(a.events(parent.id));
  assert.ok(!raw.includes(input.title) && !raw.includes(input.prompt) && !raw.includes(b.repo) && !raw.includes(controller.sessionId));
  await assert.rejects(b.call('thread.setMode', { threadId: actual.id, mode: 'fullAccess' }), { code: 'permission_denied' });
  await assert.rejects(b.call('delegation.link', { ...reserve, id: fresh(), threadId: actual.id,
    targetThreadId: parent.id, environmentId: parent.environmentId }), { code: 'permission_denied' });
});

it('FR-ORG-03/10 · 关页后停止父对话，重启仍需核对远端退出，重复确认只结算一次', async t => {
  const { a, b, parent, reserve, source, issue, expect, inspect, id, target } = await pair(t);
  const threadId = parent.id;
  await a.call('delegation.link', reserve);
  await issue();
  const running = await expect('running');
  const conclusion = { state: 'stopped' as const, taskId: running.taskId, attemptId: running.attempts[0]!.id };
  const report: LinkRequest = { action: 'confirm', id, threadId, expected: 'stopRequested', conclusion };
  assert.equal(a.app.orchestrator.hasBackground(threadId), true);
  await assert.rejects(a.call('thread.archive', { threadId }), { code: 'conflict' });
  await a.call('thread.stop', { threadId });
  await a.restart();
  assert.equal(a.app.orchestrator.hasBackground(threadId), true);
  assert.equal((await source()).links![0]!.state, 'stopRequested');
  assert.equal((await inspect()).state, 'found');
  assert.equal(b.codex.sessions[0]!.alive, true, '目标没有收到停止请求，不能声称已停止');
  await assert.rejects(a.call('delegation.link', { ...report, expected: 'unverified' }), { code: 'conflict' });
  await assert.rejects(a.raw('delegation.link', { ...report, conclusion: { ...conclusion, state: 'unknown' } }), { code: 'invalid_params' });
  await assert.rejects(a.call('delegation.link', report, viewer), { code: 'permission_denied' });
  await b.call('delegation.control', { threadId: target.id, action: 'stop', commandId: randomUUID(),
    taskId: running.taskId, attemptId: conclusion.attemptId }, controller);
  await expect('stopped');
  assert.equal((await a.call('delegation.link', report)).fresh, true);
  assert.equal((await a.call('delegation.link', report)).fresh, false);
  assert.equal(a.app.orchestrator.hasBackground(threadId), false);
  assert.equal(a.events(threadId).filter(e => e.type === 'background.ended').length, 1);
  assert.equal((await source()).links![0]!.state, 'stopped');
  assert.equal(a.events(threadId).some(e => e.type === 'notice' && e.completedTask), false);
  await a.call('thread.archive', { threadId });
});

it('FR-ORG-10 · 撤回先到，目标重启后拒绝迟到的原委派，已到达的任务不当作未送达', async t => {
  const { a, b, parent, reserve, lookup, source, input, issue, inspect, id } = await pair(t);
  await a.call('delegation.link', reserve);
  const cancel = () => b.call('delegation.lookupLink', { ...lookup, action: 'withdraw' }, controller);
  assert.deepEqual(await cancel(), { state: 'withdrawn' });
  await b.restart();
  await assert.rejects(issue(), { code: 'conflict' });
  assert.deepEqual(await inspect(), { state: 'withdrawn' });
  assert.deepEqual(await cancel(), { state: 'withdrawn' });
  assert.equal(b.codex.sessions.length, 0);
  await a.call('delegation.link', { threadId: parent.id, id, action: 'confirm', expected: 'unverified',
    conclusion: { state: 'withdrawn' } });
  assert.equal((await source()).links![0]!.state, 'withdrawn');
  const second = fresh();
  await issue({ ...input, commandId: 'rd-linked-' + second });
  const result = await b.call('delegation.lookupLink', { ...lookup, id: second, action: 'withdraw' }, controller);
  assert.equal(result.state, 'found');
  if (result.state === 'found') assert.notEqual(result.task.state, 'stopped');
});

it('FR-ORG-01/10 · 控制者后续在接收环境重试，原关联不能停止、回填或认领新尝试', async t => {
  const { a, b, reserve, issue, input, target, expect, inspect } = await pair(t);
  await a.call('delegation.link', reserve);
  b.codex.failNextSpawn = true;
  await issue(input);
  const first = await expect('failed');
  const control = { threadId: target.id, commandId: randomUUID(), taskId: first.taskId, attemptId: first.attempts[0]!.id };
  await b.call('delegation.control', { ...control, action: 'retry' });
  const next = await expect('running');
  const lookup = await inspect();
  assert.equal(lookup.state, 'found');
  if (lookup.state === 'found') assert.equal(lookup.task.attempts[0]!.state, 'failed');
  await assert.rejects(b.call('delegation.control', { ...control, commandId: randomUUID(), action: 'stop' }, controller), { code: 'conflict' });
  await assert.rejects(a.call('delegation.link', { threadId: reserve.threadId, id: reserve.id,
    action: 'confirm', expected: 'unverified', conclusion: { state: 'stopped', taskId: next.taskId, attemptId: next.attempts[1]!.id } }),
  { code: 'invalid_params' });
  assert.equal(b.codex.sessions[0]!.alive, true);
});

it('FR-ORG-01 · 已选项目不可用时不启动，不再登记新目录，未送达任务即使目标已归档也能撤回', async t => {
  const { b, issue, rows, lookup, target, input } = await pair(t);
  const moved = b.repo + '-moved';
  renameSync(b.repo, moved);
  try {
    await assert.rejects(issue(), { code: 'conflict' });
    assert.equal(rows().length, 0);
    assert.equal(b.codex.sessions.length, 0);
  } finally { renameSync(moved, b.repo); }
  await b.call('thread.archive', { threadId: target.id });
  assert.deepEqual(await b.call('delegation.lookupLink', { ...lookup, action: 'withdraw' }, controller), { state: 'withdrawn' });
  await b.call('thread.archive', { threadId: target.id, archived: false });
  await assert.rejects(issue(input), { code: 'conflict' });
  assert.equal(rows().length, 0);
});

it('FR-ORG-10 · 同名任务不能交叉核对，停止、留言也不能占用另一次跨环境登记', async t => {
  const { a, b, parent, target, reserve, issue, input, expect } = await pair(t);
  await a.call('delegation.link', reserve);
  const second = fresh();
  await a.call('delegation.link', { ...reserve, id: second });
  await issue();
  const original = await expect('running');
  const op = { threadId: target.id, commandId: 'rd-linked-' + second, taskId: original.taskId,
    attemptId: original.attempts[0]!.id };
  await assert.rejects(b.call('delegation.control', { ...op, action: 'stop' }, controller), { code: 'invalid_params' });
  await assert.rejects(b.call('delegation.message', { ...op, text: '不应发送' }, controller), { code: 'invalid_params' });
  const another = (await issue({ ...input, commandId: op.commandId })).task;
  assert.equal(another.title, original.title);
  assert.notEqual(another.taskId, original.taskId);
  const report: LinkRequest = { action: 'confirm', id: second, threadId: parent.id, expected: 'unverified',
    conclusion: { state: 'stopped', taskId: original.taskId, attemptId: op.attemptId } };
  await assert.rejects(a.call('delegation.link', report), { code: 'conflict' });
  const listing = await a.call('delegation.list', { threadId: parent.id });
  assert.deepEqual(listing.links!.map(row => row.state), ['unverified', 'unverified']);
});

it('FR-ORG-10 · 仅已核对的完成任务生成一次原尝试入口，不复制远端结果，重复核对与重启不重复通知', async t => {
  const { a, reserve, issue, input, expect, source } = await pair(t);
  const { id, threadId } = reserve;
  const prompt = '仅供远端显示的任务回填文字';
  await a.call('delegation.link', reserve);
  await issue({ ...input, prompt });
  const task = await expect('completed');
  const target = { taskId: task.taskId, attemptId: task.attempts[0]!.id };
  const report: LinkRequest = { action: 'confirm', threadId, id, expected: 'unverified', conclusion: { ...target, state: 'completed' } };
  const receipts = () => a.events(threadId).flatMap(event => event.type === 'notice' && event.completedTask ? [event.completedTask] : []);
  assert.deepEqual(receipts(), []);
  assert.equal((await a.call('delegation.link', report)).fresh, true);
  await a.restart();
  assert.equal((await a.call('delegation.link', report)).fresh, false);
  assert.deepEqual(receipts(), [target]);
  assert.ok(!JSON.stringify(a.events(threadId)).includes(prompt));
  assert.ok(!JSON.stringify(await source()).includes(prompt));
  assert.equal(a.app.orchestrator.hasBackground(threadId), false);
});

it('FR-ORG-03/04 · 未核对的跨环境尝试不能显示为空闲，父停止后不能被旧看板拖动覆盖', async t => {
  const { a, b, parent, target, reserve, lookup, issue, expect } = await pair(t);
  const threadId = parent.id;
  const board = () => a.call('thread.board', {});
  const old = await board();
  const move = (expectedVersion: string) => a.call('thread.moveCard', {
    threadId, lane: 'doing', commandId: randomUUID(), expectedVersion,
  });
  await move(old.version);
  await a.call('delegation.link', reserve);
  const pending = await board();
  const card = pending.cards.find(c => c.threadId === threadId)!;
  assert.deepEqual([card.automatic, card.lane, card.reason], ['review', 'review', 'uncertain']);
  assert.ok(!JSON.stringify(pending).includes(reserve.environmentId));
  assert.ok(!JSON.stringify(pending).includes(lookup.threadId));
  assert.equal(card.activeChildren, undefined, '不能把未送达任务算作在执行的子任务');
  await issue();
  const running = await expect('running');
  const delivery = (await b.call('thread.board', {})).cards.find(c => c.threadId === running.childThreadId)!;
  assert.equal(delivery.delegation?.parentThreadId, target.id);
  assert.equal(delivery.delegation?.taskId, running.taskId);
  const sorted = await move(pending.version);
  await a.call('thread.stop', { threadId });
  const stopped = await board();
  assert.deepEqual([stopped.cards[0]?.lane, stopped.cards[0]?.reason], ['review', 'uncertain']);
  await assert.rejects(move(sorted.version), { code: 'conflict' });
  await b.call('delegation.control', { threadId: target.id, taskId: running.taskId, attemptId: running.attempts[0]!.id,
    action: 'stop', commandId: randomUUID() }, controller);
  await expect('stopped');
  await a.call('delegation.link', { action: 'confirm', id: reserve.id, threadId, expected: 'stopRequested',
    conclusion: { state: 'stopped', taskId: running.taskId, attemptId: running.attempts[0]!.id } });
  const done = await board();
  assert.equal(done.cards[0]?.lane, done.cards[0]?.automatic);
  assert.notEqual(done.cards[0]?.reason, 'uncertain');
});
