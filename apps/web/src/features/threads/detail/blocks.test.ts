/**
 * 活动区整理逻辑的测试：增量合并、工具结果归位、提示行、请求的处理结果。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ThreadEvent } from '../../../lib/transport.ts';
import { reportedClaudeModel, buildBlocks, groupTools, latestContextUsed, requestOutcome } from './blocks.ts';

let clock = 1_000;
const at = (): number => {
  clock += 1000;
  return clock;
};
const ev = (payload: ThreadEvent['payload']): ThreadEvent => ({ threadId: 't', seq: clock / 1000, at: at(), payload });

test('同名任务按任务和尝试编号定位，普通提示和原生后台事件不会生成委派入口', () => {
  const one = { taskId: 'a', attemptId: '1' };
  const two = { taskId: 'a', attemptId: '2' };
  const first = ev({ type: 'background.started', name: '检查', delegation: one });
  const blocks = buildBlocks([
    first, ev({ type: 'background.ended', startedSeq: first.seq, outcome: 'failed' }),
    ev({ type: 'background.started', name: '检查', delegation: two }),
    ev({ type: 'background.started', name: '检查' }),
    ev({ type: 'notice', message: '[Ruddan] 检查 · 已完成' }),
    ev({ type: 'notice', message: '[Ruddan] 检查 · 已完成', completedTask: two }),
  ]);
  assert.deepEqual(blocks.map(b => b.kind === 'background' ? b.delegation : b.kind === 'notice' && b.completedTask),
    [one, two, undefined, undefined, two]);
});

test('连续成功的调用可折叠，失败、待确认与仍在运行的操作各自显示', () => {
  const call = (id: string) => ev({ type: 'tool.call', callId: id, name: 'read', summary: id, input: null });
  const result = (id: string, ok = true) => ev({ type: 'tool.result', callId: id, ok, summary: id, outputPreview: null, durationMs: 3 });
  const blocks = buildBlocks([
    call('1'), result('1'), call('2'), result('2'), call('3'), result('3', false),
    call('4'), ev({ type: 'tool.closed', callId: '4', reason: 'error' }),
    call('5'), result('5'), ev({ type: 'text.delta', text: '继续' }), call('6'), result('6'), call('7'),
  ]);
  const rows = groupTools(blocks);
  assert.deepEqual(rows.map(row => row.kind), ['tools', 'tool', 'tool', 'tool', 'assistant', 'tool', 'tool']);
  assert.deepEqual(rows.flatMap(row => row.kind === 'tools' ? row.calls : [row]), blocks);
});

test('用户气泡中的模型、附件和引用与原消息分开保留', () => {
  const [row] = buildBlocks([ev({
    type: 'user.message', messageId: 'm', followUp: 'send', text: '请看', model: 'gpt-5.5', effort: 'high',
    attachments: [{ name: 'file.txt', truncated: true, bytes: 16, delivery: 'inline' }],
    mentions: [{ threadId: 'other', title: '讨论', omitted: 0 }],
  })]);
  assert.ok(row?.kind === 'user');
  assert.deepEqual([row.text, row.model, row.effort, row.attachments?.[0]?.name, row.mentions?.[0]?.title],
    ['请看', 'gpt-5.5', 'high', 'file.txt', '讨论']);
});

test('连续的文字增量并成一段，中间隔着别的块就分开', () => {
  const blocks = buildBlocks([
    ev({ type: 'user.message', messageId: 'm1', text: '你好', followUp: 'send' }),
    ev({ type: 'turn.started', turnId: 'turn-1' }),
    ev({ type: 'text.delta', text: '你好，' }),
    ev({ type: 'text.delta', text: '我看一下。' }),
    ev({ type: 'tool.call', callId: 'c1', name: 'read', summary: '读文件', input: null }),
    ev({ type: 'text.delta', text: '好了。' }),
  ]);
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ['user', 'assistant', 'tool', 'assistant'],
  );
  const first = blocks[1];
  assert.equal(first?.kind === 'assistant' ? first.text : '', '你好，我看一下。');
  assert.equal(blocks[0]?.kind === 'user' ? blocks[0].entry : '', 'send');
});

test('工具结果并到对应的调用上', () => {
  const blocks = buildBlocks([
    ev({ type: 'tool.call', callId: 'c1', name: 'search', summary: '搜索', input: 'pattern: x' }),
    ev({ type: 'tool.call', callId: 'c2', name: 'read', summary: '读文件', input: null }),
    ev({ type: 'tool.result', callId: 'c1', ok: true, summary: '找到 1 处', outputPreview: 'a.ts:1', durationMs: 20 }),
  ]);
  const first = blocks[0];
  const second = blocks[1];
  assert.equal(first?.kind === 'tool' ? first.result?.callId : null, 'c1');
  assert.equal(second?.kind === 'tool' ? second.result : 'x', null);
});

test('FR-PRV-06 明确收尾与旧记录的回合、退出、重启边界都不会让工具卡片一直转圈或串上迟到结果', () => {
  const call = () => ev({ type: 'tool.call', callId: 'x', name: 'read', summary: '读取', input: null });
  const result = () => ev({ type: 'tool.result', callId: 'x', ok: true, summary: '完成', outputPreview: null, durationMs: 1 });
  for (const boundary of [
    ev({ type: 'tool.closed', callId: 'x', reason: 'error' }),
    ev({ type: 'turn.end', turnId: '3', reason: 'completed' }),
    ev({ type: 'session.exited', exitCode: 7, signal: null }),
    ev({ type: 'thread.state', status: 'idle', reason: 'recovered' }),
    ev({ type: 'thread.archived' }),
  ]) {
    const [old, next] = buildBlocks([call(), boundary, result(), call(), result()]).filter(b => b.kind === 'tool');
    assert.ok(old?.unconfirmed && old.result === null);
    assert.ok(next?.result?.ok && !next.unconfirmed);
  }
  const tools = buildBlocks([call(), call(), result()]).filter(b => b.kind === 'tool');
  assert.ok(tools[0]?.unconfirmed && tools[1]?.result?.ok);
});

test('FR-PRV-06 同名后台任务分别更新，主回合结束时仍跟踪，进程退出时停止等待', () => {
  const a = ev({ type: 'background.started', name: '校对' });
  const b = ev({ type: 'background.started', name: '校对' });
  const turn = ev({ type: 'turn.end', turnId: '1', reason: 'completed' });
  const end = ev({ type: 'background.ended', startedSeq: b.seq, outcome: 'ended' });
  const exit = ev({ type: 'session.exited', exitCode: 0, signal: null });
  const tasks = (events: ThreadEvent[]) => buildBlocks(events).filter(b => b.kind === 'background').map(b => b.outcome);
  assert.deepEqual(tasks([a, b, turn]), ['running', 'running']);
  assert.deepEqual(tasks([a, b, turn, end]), ['running', 'ended']);
  assert.deepEqual(tasks([a, b, turn, end, exit]), ['unconfirmed', 'ended']);
  assert.deepEqual(tasks([end]), ['ended']);
});

test('回合结束是一条提示行，用量跟着它；被停止与被拒绝各有说明', () => {
  const stopped = buildBlocks([
    ev({ type: 'usage', inputTokens: 10, outputTokens: 5, contextUsedPct: 1 }),
    ev({ type: 'checkpoint.saved', checkpointId: 'cp1', turnId: 'turn-1' }),
    ev({ type: 'turn.end', turnId: 'turn-1', reason: 'stopped' }),
  ]);
  assert.deepEqual(
    stopped.map((block) => (block.kind === 'notice' ? block.notice : block.kind)),
    ['checkpoint', 'turn-end'],
  );
  const end = stopped[1];
  assert.equal(end?.kind === 'notice' ? end.reason : '', 'stopped');
  assert.equal(end?.kind === 'notice' ? end.usage?.inputTokens : 0, 10);
});

test('审批的处理结果：拒绝选项与只给文字都算拒绝，提问总是“已回答”', () => {
  const options = [
    { id: 'allow', label: '允许', behavior: 'allow' as const },
    { id: 'deny', label: '拒绝', behavior: 'deny' as const },
  ];
  assert.equal(requestOutcome('approval', options, { decidedBy: '你', decidedAt: 1, optionId: 'allow' }), 'granted');
  assert.equal(requestOutcome('approval', options, { decidedBy: '你', decidedAt: 1, optionId: 'deny' }), 'denied');
  assert.equal(requestOutcome('approval', options, { decidedBy: '你', decidedAt: 1, text: '先别动' }), 'denied');
  assert.equal(requestOutcome('approval', null, { decidedBy: '你', decidedAt: 1, optionId: 'x' }), 'answered');
  assert.equal(requestOutcome('question', null, { decidedBy: '你', decidedAt: 1, text: '用第一种' }), 'answered');
});

test('续接失败的提示保留原文，撤回不是用户拒绝', () => {
  const [notice] = buildBlocks([ev({ type: 'notice', message: '之前的对话没有恢复' })]);
  assert.ok(notice?.kind === 'notice' && notice.notice === 'info' && notice.message === '之前的对话没有恢复');
  assert.equal(requestOutcome('approval', null, { decidedBy: 'provider', decidedAt: 1, text: 'provider-cancelled' }), 'cancelled');
  assert.equal(requestOutcome('question', null, { decidedBy: 'system', decidedAt: 1, text: 'session-exited' }), 'cancelled');
});

test('消息送达回执按标识归位，重复正文与乱序回执不混淆', () => {
  const [first, second] = buildBlocks([
    ev({ type: 'user.message', messageId: 'q1', text: '继续', followUp: 'queue' }),
    ev({ type: 'user.message', messageId: 'q2', text: '继续', followUp: 'queue' }),
    ev({ type: 'message.delivery', messageId: 'q2', state: 'failed', detail: '取消排队' }),
    ev({ type: 'message.delivery', messageId: 'q1', state: 'sent', detail: null }),
  ]);
  assert.ok(first?.kind === 'user' && first.delivery?.state === 'sent');
  assert.ok(second?.kind === 'user' && second.delivery?.detail === '取消排队');
});

test('FR-USE-08 仅显示本线程最新上报的占用，包括零，未知或异常时不猜测', () => {
  const usage = (contextUsedPct: number | null) => ev({ type: 'usage', inputTokens: 12000, outputTokens: 800, contextUsedPct });
  const events = [usage(17), usage(48.3), { ...usage(70), threadId: 'other' }];
  assert.equal(latestContextUsed(events, 't'), 48.3);
  assert.equal(latestContextUsed(events, 'missing'), null);
  assert.equal(latestContextUsed([...events, usage(0)], 't'), 0);
  for (const value of [null, NaN, Infinity, -1, 101]) assert.equal(latestContextUsed([...events, usage(value)], 't'), null);
});

test('FR-USE-04 额度窗口更新不插入对话，也不改变回合用量', () => {
  const limit = ev({ type: 'usage.limits', primary: { usedPercent: 25, resetsAt: null, windowDurationMins: 300 },
    secondary: { usedPercent: 61, resetsAt: 1700000000000 } });
  assert.deepEqual(buildBlocks([limit]), []);
  const usage = ev({ type: 'usage', inputTokens: 300, outputTokens: 25, contextUsedPct: 7 });
  const end = ev({ type: 'turn.end', turnId: 'turn', reason: 'completed' });
  assert.deepEqual(buildBlocks([usage, limit, end]), buildBlocks([usage, end]));
  assert.equal(latestContextUsed([usage, limit], 't'), 7);
});

test('FR-PRV-08 切换、回滚后重新等待上下文用量。旧会话的统计不算到新回合', () => {
  const previous = ev({ type: 'usage', inputTokens: 2400, outputTokens: 127, contextUsedPct: 38 });
  const end = ev({ type: 'turn.end', turnId: 'turn', reason: 'completed' });
  for (const boundary of [
    ev({ type: 'thread.providerChanged', from: 'A', to: 'B', model: 'model', history: 'transfer', contextChars: 1024 }),
    ev({ type: 'checkpoint.reverted', checkpointId: '1', backupId: '2', turnId: '1' }),
  ]) {
    const series = [previous, boundary, end];
    assert.equal(latestContextUsed(series, 't'), null);
    const [notice, last] = buildBlocks(series);
    assert.ok(notice?.kind === 'notice' && (notice.change?.to === 'B' || notice.restored?.checkpointId === '1'));
    assert.ok(last?.kind === 'notice' && !last.usage);
    assert.equal(latestContextUsed([...series, previous], 't'), 38);
  }
});

test('Claude 只显示同一账号最近完整回合的具体版本，混合用量和改换账号后不推断', () => {
  const usage = (model:string) => ev({type:'usage',model,inputTokens:1,outputTokens:1,contextUsedPct:null});
  const start=ev({type:'turn.started',turnId:'1'});
  const end=ev({type:'turn.end',turnId:'1',reason:'completed'});
  const row=usage('claude-sonnet-5-6');
  const prev=[start,row,end];
  assert.equal(reportedClaudeModel(prev,'t'),'claude-sonnet-5-6');
  assert.equal(reportedClaudeModel(prev,'other'),undefined);
  assert.equal(reportedClaudeModel([start,row,usage('claude-opus-5-6'),end],'t'),undefined);
  assert.equal(reportedClaudeModel([start,usage('sonnet'),end],'t'),undefined);
  assert.equal(reportedClaudeModel([...prev,ev({type:'thread.providerChanged',from:'Claude',to:'Claude',
    history:'none',contextChars:0,model:null})],'t'),undefined);
});

test('FR-ORG-02 · 同名原生子智能体和普通后台任务按开始编号关联，单页与完整历史一致', () => {
  const first = ev({ type: 'background.started', name: 'reviewer', nativeAgent: true });
  const second = ev({ type: 'background.started', name: 'reviewer' });
  const end = ev({ type: 'background.ended', startedSeq: first.seq, outcome: 'failed',
    nativeAgent: { name: 'reviewer', startedAt: first.at } });
  const [native, ordinary] = buildBlocks([first, second, end]);
  assert.deepEqual(native, { kind: 'background', name: 'reviewer', nativeAgent: true, seq: first.seq,
    at: first.at, endedAt: end.at, outcome: 'failed' });
  assert.deepEqual(buildBlocks([end]), [native]);
  assert.equal(ordinary?.kind === 'background' && ordinary.nativeAgent, undefined);
  assert.equal(ordinary?.kind === 'background' && ordinary.outcome, 'running');
});

test('主对话只保留对应子任务的最新进度，完成只留回执，没有起点的状态和普通消息原样保留', () => {
  const ref = { taskId:'task', attemptId:'one' };
  const start = ev({ type:'background.started', name:'复现问题', delegation:ref });
  const progress = (state: 'starting' | 'running' | 'waiting') => ev({
    type:'notice', message:'更新', taskProgress:{ ...ref, attempt:1, state },
  });
  const wrong = ev({ type:'notice', message:'另一个任务', taskProgress:{ ...ref, taskId:'other', attempt:1, state:'starting' } });
  const info = ev({ type:'notice', message:'[Ruddan] 复现问题 · 执行中 · 第 1 次尝试' });
  const rows = [start,progress('starting'),progress('running'),wrong,info,progress('waiting')];
  const blocks = buildBlocks(rows);
  assert.deepEqual(blocks.map(b => b.kind === 'background' ? b.progress?.state : b.kind === 'notice' ? b.message : b.kind),
    ['waiting','另一个任务','[Ruddan] 复现问题 · 执行中 · 第 1 次尝试']);
  assert.equal(buildBlocks([progress('running')])[0]?.kind, 'notice');
  const ended = ev({ type:'background.ended', startedSeq:start.seq, outcome:'ended' });
  const receipt = ev({ type:'notice', completedTask:ref, message:'完成' });
  assert.deepEqual(buildBlocks([...rows, ended, receipt]).map(b => b.kind), ['notice','notice','notice']);
});

test('同名任务及其重试留在各自记录，失败不会显示为仍在运行', () => {
  const ref = { taskId:'same', attemptId:'old' };
  const first = ev({ type:'background.started', name:'同名', delegation:ref });
  const next = {...ref,attemptId:'next'};
  const blocks = buildBlocks([first,
    ev({ type:'background.ended', startedSeq:first.seq, outcome:'failed' }),
    ev({ type:'notice', message:'错误', taskProgress:{ ...ref, attempt:1, state:'failed' } }),
    ev({ type:'background.started', name:'同名', delegation:next }),
    ev({ type:'notice', message:'运行', taskProgress:{ ...next, attempt:2, state:'running' } }),
  ]);
  assert.deepEqual(blocks.map(b => b.kind === 'background' && [b.outcome, b.progress?.attempt, b.progress?.state]),
    [['failed',1,'failed'],['running',2,'running']]);
});
