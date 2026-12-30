import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import type { ThreadEventPayload } from '@marina/contracts';
import { Db } from '../db.ts';
import { transferPlan } from './transcript.ts';

function fixture(t: TestContext) {
  const db = new Db(':memory:');
  t.after(() => db.close());
  db.migrate();
  db.raw.exec("INSERT INTO streams(id,last_seq) VALUES('id',0)");
  const insert = db.raw.prepare("INSERT INTO events(stream_id,seq,at,payload) VALUES('id',?,0,?)");
  let n = 0;
  const emit = (p: ThreadEventPayload) => insert.run(++n, JSON.stringify(p));
  const text = (s: string) => emit({ type: 'text.delta', text: s });
  const ask = (s: string, state: 'sent' | 'unconfirmed' | 'failed' = 'sent') => {
    const messageId = 'msg-' + n;
    emit({ type: 'user.message', text: s, followUp: 'send', messageId });
    emit({ type: 'message.delivery', state, messageId, detail: null });
  };
  const save = (turn: string) => emit({ type: 'checkpoint.saved', turnId: turn, checkpointId: turn });
  const restore = (checkpointId: string, backupId: string) => emit({ type: 'checkpoint.reverted', checkpointId, backupId, turnId: null });
  return { db, emit, text, ask, save, restore, plan: (max = 4096) => transferPlan(db, 'id', n, max) };
}

it('FR-PRV-08 回滚后仅转移所选路径，撤回备份及再次回滚仍能找回对应分支', t => {
  const f = fixture(t);
  f.ask('先做甲'); f.text('甲完'); f.text('成'); f.save('1');
  f.ask('再做乙'); f.text('乙完成'); f.save('2');
  f.restore('1', '3');
  f.ask('改做丙'); f.text('丙完成'); f.save('4');
  const a = f.plan().context!;
  assert.match(a, /先做甲[\s\S]*甲完成[\s\S]*改做丙[\s\S]*丙完成/);
  assert.ok(!a.includes('乙'));
  f.restore('3', '5');
  assert.match(f.plan().context!, /甲完成[\s\S]*乙完成/);
  assert.ok(!f.plan().context!.includes('丙'));
  f.restore('5', '6');
  assert.equal(f.plan().context, a);
  f.emit({ type: 'thread.providerChanged', history: 'none', from: 'a', to: 'b', model: null, contextChars: 0 });
  f.ask('从这里重新开始');
  assert.ok(!f.plan().context!.includes('甲'));
  assert.ok(f.plan().context!.includes('从这里重新开始'));
});

it('FR-PRV-08 只带已送达的请求和结果摘要，原始输出、未确认的消息与审批答复不转交', t => {
  const f = fixture(t);
  f.ask('原请求');
  f.text('逐'); f.text('字'); f.text('回复');
  f.ask('未确认', 'unconfirmed');
  f.ask('发送失败', 'failed');
  f.emit({ type: 'tool.call', name: '工具', callId: 'c', summary: '内部输入', input: '原始参数' });
  f.emit({ type: 'tool.result', ok: true, callId: 'c', summary: '测试已完成', outputPreview: '原始输出', durationMs: 1 });
  f.emit({ type: 'user.message', text: '审批答复', followUp: 'response', messageId: 'response' });
  f.emit({ type: 'message.delivery', messageId: 'response', state: 'sent', detail: null });
  const plan = f.plan();
  assert.match(plan.context!, /原请求[\s\S]*逐字回复[\s\S]*测试已完成/);
  assert.doesNotMatch(plan.context!, /内部输入|原始参数|原始输出|审批答复|未确认|发送失败/);
  assert.equal(plan.stats?.keyActivities, 1);
});

it('FR-PRV-08 长历史压紧时只保留原始请求和最近记录，预算内不会切断 emoji', t => {
  const f = fixture(t);
  f.ask('开头' + '🧭'.repeat(12000) + '末尾');
  for (let i = 0; i < 170; i++) { f.ask('任务' + i + '。'.repeat(80)); f.text('完成' + i); }
  const plan = f.plan(1400);
  assert.ok(plan.context!.length <= 1400);
  assert.equal(Buffer.from(plan.context!).toString(), plan.context);
  assert.match(plan.context!, /开头[\s\S]*末尾[\s\S]*任务169[\s\S]*完成169/);
  assert.equal(plan.stats!.recentMessages + plan.stats!.droppedMessages, 340);
  assert.equal(plan.stats!.originalRequest, 'elided');
});

it('FR-PRV-08 最后一条回复超过预算时保留末尾结论与对应请求，关键活动和原始请求仍在', t => {
  const f = fixture(t);
  f.ask('原始请求'); f.text('已开始');
  f.ask('核对最终结果');
  f.emit({ type: 'tool.result', ok: true, callId: 'c', summary: '打包完成', outputPreview: null, durationMs: 1 });
  f.text('长回复开头');
  for (let i = 0; i < 200; i++) f.text('🧭'.repeat(108));
  f.text('最后结论');
  for (const max of [512, 1024, 2048, 8192]) {
    const plan = f.plan(max);
    assert.ok(plan.context!.length <= max);
    assert.equal(Buffer.from(plan.context!).toString(), plan.context);
    assert.match(plan.context!, /原始请求[\s\S]*打包完成[\s\S]*核对最终结果[\s\S]*长回复开头[\s\S]*最后结论/);
    assert.equal(plan.stats!.recentMessages, 2);
    assert.equal(plan.stats!.droppedMessages, 1);
  }
});
