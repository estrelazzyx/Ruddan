import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import { scratch } from '../src/workspace/test-helpers.ts';
import { bootKernel, createThread, waitFor } from './helpers.ts';

async function fixture(t: TestContext) {
  const tmp = scratch('tool-lifecycle');
  let k = bootKernel(tmp.dir);
  t.after(() => { try { k.close(); } finally { tmp.cleanup(); } });
  const id = await createThread(k);
  let n = 0;
  const begin = async () => {
    const sent = await k.orchestrator.execute({ commandId: 'm' + ++n, type: 'thread.send', threadId: id, text: 'hang' });
    assert.ok(sent.ok);
    await waitFor(() => k.adapter!.sessions.some(s => s.alive && s.received.includes('write:hang')), '会话接收任务');
  };
  await begin();
  const report = (event: ProviderEvent) => k.adapter!.sessions.at(-1)!.report(event);
  const tool = (callId: string, summary = '查看状态') => report({ type: 'tool.call', name: 'Read', summary, callId });
  const end = (callId: string) => report({ type: 'tool.result', callId, ok: true, summary: '完成' });
  const events = () => k.store.readEvents(id, 1, 500).map(row => row.payload);
  const pending = () => k.db.raw.prepare('SELECT count(*) AS n FROM activity_calls WHERE stream_id=? AND pending_id IS NOT NULL').get(id)?.n;
  const recover = () => { k.abandon(); k = bootKernel(tmp.dir); };
  return { id, get k() { return k; }, begin, report, tool, end, events, pending, recover };
}

for (const reason of ['completed', 'interrupted', 'error', 'session-exited', 'archived', 'recovered'] as const) {
  it('FR-PRV-06 工具调用按真实结果或未确认收尾一次 · ' + reason, async t => {
    const f = await fixture(t);
    f.tool('a');
    f.tool('b');
    f.end('a');
    f.tool('c');
    assert.equal(f.pending(), 2);
    if (reason === 'session-exited') f.k.adapter!.sessions[0]!.exit(7);
    else if (reason === 'archived') {
      const receipt = await f.k.orchestrator.execute({ commandId: 'archive', type: 'thread.archive', threadId: f.id, archived: true });
      assert.ok(receipt.ok);
    } else if (reason === 'recovered') f.recover();
    else {
      f.report({ type: 'turn.ended', reason });
      f.report({ type: 'turn.ended', reason });
      f.k.adapter!.sessions[0]!.exit(0);
    }
    const events = f.events();
    assert.deepEqual(events.filter(e => e.type === 'tool.closed'), ['b', 'c'].map(callId => ({ type: 'tool.closed', callId, reason })));
    assert.deepEqual(events.filter(e => e.type === 'tool.result').map(e => e.callId), ['a']);
    assert.equal(f.pending(), 0);
    f.recover();
    assert.deepEqual(f.events(), events);
  });
}

it('FR-PRV-06 编号可跨回合复用，重复开始不生成多张卡，已关闭的调用不能吃掉新结果', async t => {
  const f = await fixture(t);
  f.tool('step', '第一次');
  f.tool('step', '第一次');
  assert.equal(f.events().filter(e => e.type === 'tool.call').length, 1);
  f.tool('step', '同一轮复用');
  f.report({ type: 'turn.ended', reason: 'completed' });
  await f.begin();
  f.tool('step', '下一轮');
  f.end('step');
  f.report({ type: 'turn.ended', reason: 'completed' });
  const stream = f.events();
  assert.deepEqual(stream.filter(e => e.type === 'tool.closed').map(e => e.reason), ['replaced', 'completed']);
  assert.deepEqual(stream.filter(e => e.type.startsWith('tool.')).map(e => e.type), [
    'tool.call', 'tool.closed', 'tool.call', 'tool.closed', 'tool.call', 'tool.result',
  ]);
  assert.equal(f.pending(), 0);
});
