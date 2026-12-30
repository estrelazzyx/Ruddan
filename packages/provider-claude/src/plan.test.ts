import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProviderEvent, StartSessionInput } from '@marina/provider-core';
import { ClaudeSession } from './session.ts';

function harness(mode: StartSessionInput['mode'] = 'supervised', kill?: () => void) {
  const events: ProviderEvent[] = [];
  const wire: { type: string; request_id?: string; request?: { mode: string }; response?: unknown; message?: unknown }[] = [];
  const session = new ClaudeSession({
    mode, model: 'initial', onKill: kill, emit: e => events.push(e),
    sink: { write: line => wire.push(JSON.parse(line)) },
  });
  const plan = () => session.writeWithReceipt('拟定计划', [{ mediaType: 'image/png', data: 'YQ==' }], 'initial', undefined, true);
  const ack = (mode?: string, id = wire.at(-1)?.request_id, subtype = 'success') =>
    session.handleFrame({ type: 'control_response', response: { subtype, request_id: id, response: { mode } } });
  const end = (uuid: string) => session.handleFrame({ type: 'result', subtype: 'success', uuid });
  const users = () => wire.filter(f => f.type === 'user');
  const exitPlan = (id: string) => session.handleFrame({
    type: 'control_request', request_id: id,
    request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: '人工复核后继续' } },
  });
  return { events, wire, session, plan, ack, end, users, exitPlan };
}

for (const [start, target] of [['supervised', 'default'], ['autoAcceptEdits', 'acceptEdits']] as const) {
  test('FR-THR-11 Claude 在计划回执前保留正文和图片，结束后恢复 ' + target, async () => {
    const h = harness(start);
    const receipt = h.plan();
    const follow = h.session.writeWithReceipt('下一条');
    assert.deepEqual(h.wire[0]?.request, { subtype: 'set_permission_mode', mode: 'plan' });
    assert.equal(h.wire.length, 1);
    const first = h.wire[0]?.request_id;
    h.ack('plan', 'other');
    h.session.handleLine('{"type":"system","subtype":"status","permissionMode":"plan"}');
    assert.equal(h.users().length, 0);
    h.ack('plan', first);
    assert.equal((await receipt).state, 'sent');
    assert.deepEqual(h.users()[0]?.message, { role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } },
      { type: 'text', text: '拟定计划' },
    ] });
    assert.equal(h.wire.length, 2);
    h.end('first');
    const restore = h.wire.at(-1);
    assert.equal(restore?.request?.mode, target);
    h.ack('plan', first);
    h.end('first');
    assert.equal(h.users().length, 1);
    h.ack(target, restore?.request_id);
    assert.equal((await follow).state, 'sent');
    assert.equal(h.users().length, 2);
    h.end('second');
    h.session.write('普通回合');
    assert.equal(h.users().length, 3);
    assert.equal(h.wire.length, 5);
  });
}

test('FR-THR-11 Claude 等待在途普通轮，连续两次计划都须重新核对', async () => {
  const h = harness();
  h.session.write('普通');
  const first = h.plan();
  const second = h.plan();
  assert.equal(h.wire.length, 1);
  h.end('normal');
  h.ack('plan');
  await first;
  assert.equal(h.users().length, 2);
  h.end('planA');
  assert.equal(h.wire.at(-1)?.request?.mode, 'plan');
  h.ack('plan');
  await second;
  assert.equal(h.users().length, 3);
});

for (const [label, confirmation, subtype] of [
  ['空回执', undefined, 'success'], ['回执不匹配', 'default', 'success'], ['切换错误', 'plan', 'error'],
] as const) {
  test('FR-THR-11 Claude ' + label + '不发计划或后续消息，普通重试要先恢复', async () => {
    const h = harness();
    const one = h.plan();
    const two = h.session.writeWithReceipt('不要顺带发出');
    h.ack(confirmation, undefined, subtype);
    assert.deepEqual((await Promise.all([one, two])).map(r => r.state), ['failed', 'failed']);
    assert.equal(h.users().length, 0);
    assert.equal(h.events.find(e => e.type === 'turn.ended')?.reason, 'error');
    const retry = h.session.writeWithReceipt('另发一次');
    assert.equal(h.wire.at(-1)?.request?.mode, 'default');
    h.ack('manual');
    assert.equal((await retry).state, 'sent');
    assert.equal(h.users().length, 1);
  });
}

test('FR-THR-11 Claude 还原普通模式失败不误发，识别控制超时及迟到回执', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness();
  const first = h.plan();
  h.ack('plan');
  await first;
  h.end('plan');
  const retry = h.session.writeWithReceipt('执行');
  const id = h.wire.at(-1)?.request_id;
  h.ack('plan', id);
  assert.equal((await retry).state, 'failed');
  const next = h.plan();
  const nextId = h.wire.at(-1)?.request_id;
  t.mock.timers.tick(10_001);
  assert.equal((await next).state, 'failed');
  h.ack('plan', nextId);
  h.ack('default', id);
  assert.equal(h.users().length, 1);
  assert.equal(h.events.filter(e => e.type === 'turn.ended' && e.reason === 'error').length, 2);
});

test('FR-THR-11 Claude 收到人工决定前不退出计划，不重复创建同请求，拒绝与允许分别原样交回', async () => {
  for (const optionId of ['allow', 'deny']) {
    const h = harness('autoAcceptEdits');
    const receipt = h.plan();
    h.ack('plan');
    await receipt;
    h.exitPlan('r1');
    h.exitPlan('r1');
    const approvals = h.events.filter(e => e.type === 'permission.request');
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.toolName, 'ExitPlanMode');
    assert.equal(approvals[0]?.kind, 'other');
    assert.equal(approvals[0]?.optionOutcomes, null);
    assert.deepEqual(h.events.filter(e => e.type === 'text.delta'), [{ type: 'text.delta', text: '人工复核后继续' }]);
    assert.equal(h.wire.length, 2);
    h.session.respond('r1', { optionId });
    assert.deepEqual(h.wire.at(-1)?.response, { subtype: 'success', request_id: 'r1',
      response: optionId === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: '用户拒绝了这次操作' } });
    assert.throws(() => h.session.respond('r1', { optionId }));
  }
});

test('FR-THR-11 Claude 控制等待遇中断、进程退出或主动结束均不补发', async () => {
  for (const action of ['interrupt', 'exit', 'kill']) {
    const h = harness('supervised', () => {});
    const receipt = h.plan();
    const id = h.wire.at(-1)?.request_id;
    if (action === 'interrupt') h.session.interrupt();
    if (action === 'kill') h.session.kill();
    if (action !== 'exit') h.ack('plan', id);
    h.session.finish({ exitCode: 1, signal: null });
    h.ack('plan', id);
    assert.equal((await receipt).state, 'failed');
    assert.equal(h.users().length, 0);
    const ends = h.events.filter(e => e.type === 'turn.ended');
    assert.equal(ends.length, 1);
    assert.equal(ends[0]?.reason, action === 'exit' ? 'error' : 'interrupted');
  }
});

test('FR-THR-11 Claude 无人工通道或本轮模型与启动不符时拒绝计划，普通完全访问不受影响', () => {
  const h = harness('fullAccess');
  assert.throws(h.plan, /人工审批/);
  assert.throws(() => h.session.write('未确认的模型', [], 'not-started', undefined, true), /新模型/);
  assert.equal(h.wire.length, 0);
  h.session.write('按原模式发送');
  assert.equal(h.users().length, 1);
});
