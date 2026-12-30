import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import { CLAUDE_CAPABILITIES } from './driver.ts';
import { ClaudeSession } from './session.ts';

function fixture(model: string | null = 'claude-sonnet-5-6') {
  const events: ProviderEvent[] = [];
  const frames: { type: string; request_id?: string; request?: { subtype: string; mode?: string; settings?: object } }[] = [];
  const session = new ClaudeSession({ model, mode: 'supervised', emit: e => events.push(e),
    sink: { write: line => frames.push(JSON.parse(line)) } });
  const end = () => session.handleFrame({ type: 'result', subtype: 'success' });
  const respond = (subtype = 'success', id = frames.at(-1)?.request_id, data = {}) =>
    session.handleFrame({ type: 'control_response', response: { request_id: id, subtype, response: data } });
  const users = () => frames.filter(f => f.type === 'user').length;
  return { session, events, frames, end, respond, users };
}

test('FR-PRV-08 Claude 同一会话逐轮切换推理强度。收到匹配的成功回执才发正文，恢复默认只清本会话', async () => {
  assert.equal(CLAUDE_CAPABILITIES.supportsTurnEffort, true);
  const { session, frames, end, respond, users } = fixture();
  session.write('原样发送');
  assert.equal(users(), 1);
  end();
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max', undefined]) {
    const before = users();
    const sent = session.writeWithReceipt('测试正文', [], undefined, level);
    assert.deepEqual(frames.at(-1)?.request, { subtype: 'apply_flag_settings', settings: { effortLevel: level ?? null } });
    const request = frames.at(-1)?.request_id;
    respond('success', 'stale');
    assert.equal(users(), before);
    respond();
    respond('success', request);
    assert.equal((await sent).state, 'sent');
    assert.equal(users(), before + 1);
    end();
    session.write('相同强度无需重复设置', [], undefined, level);
    assert.equal(users(), before + 2);
    end();
  }
});

test('FR-PRV-08 Claude 排队的强度和计划设置依次确认，不抢占正在进行的回合', async () => {
  const { session, frames, end, respond, users } = fixture(null);
  session.write('上个回合');
  const pending = session.writeWithReceipt('只规划', [], undefined, 'max', true);
  assert.equal(frames.length, 1);
  end();
  assert.equal(frames.at(-1)?.request?.subtype, 'apply_flag_settings');
  respond();
  assert.equal(frames.at(-1)?.request?.mode, 'plan');
  assert.equal(users(), 1);
  respond('success', undefined, { mode: 'plan' });
  assert.equal((await pending).state, 'sent');
  end();
  session.write('普通', [], undefined, 'low');
  respond();
  assert.equal(frames.at(-1)?.request?.mode, 'default');
  respond('success', undefined, { mode: 'default' });
  assert.equal(users(), 3);
});

test('FR-PRV-08 Claude 拒绝设置强度时不发送，下一条按之前值核实，取消后的回执失效', async () => {
  const { session, frames, respond, users, events } = fixture('opus');
  const failed = session.writeWithReceipt('不要发这条', [], undefined, 'max');
  assert.equal(users(), 0);
  respond('error');
  assert.equal((await failed).state, 'failed');
  assert.equal(events.some(e => e.type === 'turn.ended' && e.reason === 'error'), true);
  session.write('中断前', [], undefined, 'high');
  const id = frames.at(-1)?.request_id;
  session.interrupt();
  session.write('使用默认');
  assert.deepEqual(frames.at(-1)?.request?.settings, { effortLevel: null });
  respond('success', id);
  assert.equal(users(), 0);
  respond();
  assert.equal(users(), 1);
});

test('FR-PRV-08 旧版拒绝强度设置后恢复默认可继续，已确认的上次档位仍可沿用', async () => {
  for (const previous of [undefined, 'high']) {
    const { session, respond, end, users, frames } = fixture('claude-opus-5-5');
    if (previous) {
      session.write('上一次', [], undefined, previous);
      respond();
      end();
    }
    const before = users();
    const attempt = session.writeWithReceipt('不应送出', [], undefined, 'max');
    respond('error');
    assert.equal((await attempt).state, 'failed');
    assert.equal(users(), before);
    const restored = session.writeWithReceipt('恢复', [], undefined, previous);
    assert.equal(frames.at(-1)?.type, 'user');
    assert.equal((await restored).state, 'sent');
    assert.equal(users(), before + 1);
    end();
  }
});

test('FR-PRV-08 Claude 不支持的档位或旧模型不能在驱动中静默降级', () => {
  for (const [model, effort] of [['haiku','ultra'], ['claude-opus-4-6','xhigh'], ['claude-haiku-4-5','low']] as const) {
    const { session, frames } = fixture(model);
    assert.throws(() => session.write('测试', [], undefined, effort), /强度/);
    assert.deepEqual(frames, []);
  }
});
