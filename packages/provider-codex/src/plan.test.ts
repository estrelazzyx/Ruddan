import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import { CODEX_CAPABILITIES } from './driver.ts';
import { CodexSession } from './session.ts';
import type { ModeOverride } from './plan.ts';

const presets = { data: [{ mode: 'plan', reasoning_effort: 'medium' }, { mode: 'default' }] };
const modelInfo = { model: 'primary', reasoningEffort: 'high' };
const initial = { approvalPolicy: 'on-request', sandbox: 'workspace-write' } as const;

function harness(result: object = modelInfo, resume = false) {
  const events: ProviderEvent[] = [];
  const wire: { id?: number; method?: string; params?: unknown; result?: unknown }[] = [];
  const session = new CodexSession({
    emit: e => events.push(e), sink: { write: line => wire.push(JSON.parse(line)) },
    cwd: '/tmp/project', client: { name: 'test', version: '1' }, policy: initial,
    resumeSessionId: resume ? 'main' : null,
  });
  const frame = (data: unknown) => session.handleLine(JSON.stringify(data));
  const answer = (response: unknown) => frame({ id: wire.at(-1)?.id, result: response });
  const confirm = (id: string) => answer({ turn: { id, status: 'inProgress' } });
  const finish = (id: string, items: unknown[] = []) => frame({ method: 'turn/completed',
    params: { threadId: 'main', turn: { id, status: 'completed', items } } });
  const starts = () => wire.filter(item => item.method === 'turn/start');
  const params = () => starts().at(-1)?.params as ModeOverride & { input: unknown[]; model?: string; effort?: string };
  session.start();
  answer({ userAgent: 'sample' });
  assert.equal(wire.at(-1)?.method, resume ? 'thread/resume' : 'thread/start');
  answer({ thread: { id: 'main' }, ...result });
  const plan = (model?: string, effort?: string) => session.writeWithReceipt('先列出计划', [], model, effort, true);
  return { wire, events, session, frame, answer, confirm, finish, starts, params, plan };
}

test('FR-THR-11 Codex 普通回合无需探测，确认计划和恢复能力后才发送，恢复启动策略和模型', async () => {
  assert.equal(CODEX_CAPABILITIES.supportsPlan, true);
  const h = harness();
  h.session.write('普通');
  assert.equal(h.wire.at(-1)?.method, 'turn/start');
  assert.equal(h.params().collaborationMode, undefined);
  h.confirm('normal');
  const one = h.session.writeWithReceipt('计划', [{ mediaType: 'image/png', data: 'YQ==' }], 'other', 'low', true);
  const two = h.session.writeWithReceipt('返回普通');
  assert.equal(h.starts().length, 1);
  h.finish('normal');
  assert.equal(h.wire.at(-1)?.method, 'collaborationMode/list');
  assert.equal(h.starts().length, 1);
  h.answer(presets);
  const p = h.params();
  assert.deepEqual(p.collaborationMode, { mode: 'plan', settings: {
    model: 'other', reasoning_effort: 'low', developer_instructions: null,
  } });
  assert.equal(p.approvalPolicy, 'untrusted');
  assert.deepEqual(p.sandboxPolicy, { type: 'readOnly' });
  assert.equal(p.model, undefined);
  assert.equal(p.effort, undefined);
  assert.deepEqual(p.input, [{ type: 'text', text: '计划' }, { type: 'image', url: 'data:image/png;base64,YQ==' }]);
  h.confirm('a');
  assert.equal((await one).state, 'sent');
  h.finish('a');
  const restored = h.params();
  assert.deepEqual(restored.collaborationMode, { mode: 'default', settings: {
    model: 'primary', reasoning_effort: 'high', developer_instructions: null,
  } });
  assert.equal(restored.approvalPolicy, initial.approvalPolicy);
  assert.deepEqual(restored.sandboxPolicy, { type: 'workspaceWrite' });
  h.confirm('b');
  assert.equal((await two).state, 'sent');
  h.finish('b');
  h.session.write('普通', [], 'explicit', 'minimal');
  assert.equal(h.params().collaborationMode, undefined);
  assert.equal(h.params().model, 'explicit');
  assert.equal(h.params().effort, 'minimal');
  assert.equal(h.wire.filter(e => e.method === 'collaborationMode/list').length, 1);
});

test('FR-THR-11 Codex 同模型沿用线程力度，临时更换模型使用计划预设，普通轮优先显式目标', () => {
  const h = harness();
  h.session.write('初稿', [], undefined, undefined, true);
  h.answer(presets);
  assert.equal(h.params().collaborationMode.settings.reasoning_effort, 'high');
  h.confirm('a');
  h.finish('a');
  h.session.write('换个模型复核', [], 'other', undefined, true);
  assert.equal(h.params().collaborationMode.settings.reasoning_effort, 'medium');
  h.confirm('b');
  h.finish('b');
  h.session.write('仅本次换成另一模型', [], 'last', 'low');
  assert.deepEqual(h.params().collaborationMode.settings, {
    model: 'last', reasoning_effort: 'low', developer_instructions: null,
  });
});

test('FR-THR-11 Codex 续接仍在计划模式，普通消息先恢复，力度不沿用计划', async () => {
  const h = harness({ ...modelInfo, collaborationMode: { mode: 'plan' } }, true);
  const next = h.session.writeWithReceipt('继续');
  assert.equal(h.wire.at(-1)?.method, 'collaborationMode/list');
  h.answer(presets);
  assert.deepEqual(h.params().collaborationMode, { mode: 'default', settings: {
    model: 'primary', reasoning_effort: null, developer_instructions: null,
  } });
  h.confirm('b');
  assert.equal((await next).state, 'sent');
});

test('FR-THR-11 Codex 计划正文只采纳本线程已确认回合的最终条目，忽略流式预览、旧回合和重复快照', () => {
  const h = harness();
  const item = { id: 'p1', type: 'plan', text: '先核对再修改' };
  const notify = (turnId: string, threadId: string, entry: typeof item) =>
    h.frame({ method: 'item/completed', params: { threadId, turnId, item: entry } });
  h.session.write('计划', [], undefined, undefined, true);
  h.answer(presets);
  notify('a', 'other', { ...item, text: '其他线程' });
  h.frame({ method: 'item/plan/delta', params: { threadId: 'main', turnId: 'a', itemId: 'p1', delta: '预览' } });
  notify('a', 'main', item);
  notify('old', 'main', { ...item, text: '同编号迟到' });
  assert.equal(h.events.some(e => e.type === 'text.delta'), false);
  h.confirm('a');
  assert.deepEqual(h.events.filter(e => e.type === 'text.delta').map(e => e.text), [item.text]);
  notify('old', 'main', { ...item, id: 'not-current' });
  notify('a', 'main', item);
  h.finish('a', [item, { ...item, id: 'p2', text: '第二段' }]);
  notify('a', 'main', { ...item, id: 'late' });
  assert.deepEqual(h.events.filter(e => e.type === 'text.delta').map(e => e.text), [item.text, '第二段']);
});

test('FR-THR-11 Codex 尚未收到 turn/start 回执就拿到完成快照，仍先交付正文再结束回合', async () => {
  const h = harness();
  const pending = h.plan();
  h.answer(presets);
  h.finish('quick', [{ type: 'plan', id: 'item', text: '完整内容' }]);
  assert.equal((await pending).state, 'sent');
  assert.deepEqual(h.events.slice(-2), [
    { type: 'text.delta', text: '完整内容', plan:true },
    { type: 'turn.ended', reason: 'completed', providerTurnId: 'quick' },
  ]);
});

test('FR-THR-11 Codex 不支持原生模式、无法恢复或模型未知时不降级为普通发送', async () => {
  for (const result of [null, {}, { data: [{ mode: 'plan' }] }, { data: [{ mode: 'default' }] }, presets]) {
    const h = harness(result === presets ? {} : modelInfo);
    const receipt = h.plan();
    if (!result) h.frame({ id: h.wire.at(-1)?.id, error: { code: -32601, message: 'not supported' } });
    else h.answer(result);
    assert.equal((await receipt).state, 'failed');
    assert.equal(h.starts().length, 0);
    assert.equal(h.session.alive, false);
  }
});

test('FR-THR-11 Codex 计划选择被拒绝时后续任务保持未投递，不自动按原模式重发', async () => {
  const h = harness();
  const rejected = h.plan();
  const queued = h.session.writeWithReceipt('不要误发');
  h.answer(presets);
  h.frame({ id: h.wire.at(-1)?.id, error: { code: -32602, message: 'unsupported mode' } });
  assert.equal((await rejected).state, 'failed');
  assert.equal(h.starts().length, 1);
  assert.equal((await queued).state, 'failed');
});

test('FR-THR-11 Codex 探测时中断或超时不发消息，迟到的支持回执不会触发补发', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const abort of ['timeout', 'interrupt']) {
    const h = harness();
    const receipt = h.plan();
    if (abort === 'interrupt') h.session.interrupt();
    else t.mock.timers.tick(10_001);
    h.answer(presets);
    assert.equal(h.starts().length, 0);
    assert.equal((await receipt).state, 'failed');
    assert.equal(h.session.alive, false);
  }
});

test('FR-THR-11 Codex 计划遇到编辑审批等待人工决定，文字拒绝反馈继续保持只读计划', async () => {
  const h = harness();
  const receipt = h.plan();
  h.answer(presets);
  h.confirm('a');
  await receipt;
  h.frame({ id: 100, method: 'item/fileChange/requestApproval',
    params: { threadId: 'main', turnId: 'a', itemId: 'file-change', reason: 'update' } });
  assert.equal(h.wire.some(e => e.id === 100), false);
  assert.equal(h.events.filter(e => e.type === 'permission.request').length, 1);
  h.session.respond('file-change', { text: '请先提供依据' });
  assert.deepEqual(h.wire.at(-1), { id: 100, result: { decision: 'decline' } });
  h.finish('a');
  assert.equal(h.params().collaborationMode.mode, 'plan');
  assert.deepEqual(h.params().sandboxPolicy, { type: 'readOnly' });
  assert.deepEqual(h.params().input, [{ type: 'text', text: '请先提供依据' }]);
});
