import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { ProviderTarget } from '@marina/contracts';
import { FakeSession } from './fake-adapter.ts';
import { jobHost } from './job-host.ts';
import { waitFor } from './helpers.ts';

it('FR-PRV-08 · Opus 5.5 切档沿用同一会话，最高档跨模型不继承，重新启动按对话恢复', async t => {
  const host = await jobHost(t, {}, [], ['codex','claude']);
  const writer = t.mock.method(FakeSession.prototype, 'write');
  const model = 'claude-opus-5-5';
  const input = { driverId: 'claude', command: ['claude'], cwd: host.repo, model };
  for (const [driverId, name, effort] of [
    ['claude',model,'persistent'], ['claude','claude-sonnet-4-6','xhigh'],
    ['codex','gpt-5.5','max'], ['claude','my/claude','high'],
  ] as const) {
    await assert.rejects(host.call('thread.create', { ...input, driverId, command: [driverId], model:name, effort }), { code:'unsupported' });
  }
  assert.equal(host.claude.sessions.length, 0);
  const { thread } = await host.call('thread.create', { ...input, effort: 'max' });
  const threadId = thread.id;
  const run = (text: string, effort?: string | null) =>
    host.call('thread.send', { threadId, text, clientMessageId: text, ...(effort !== undefined && {effort}) });
  const summary = () => host.app.orchestrator.getThread(threadId)!;
  const idle = async (n: number) => waitFor(() => writer.mock.calls.length === n && summary().status === 'idle', '完成指定回合');
  for (const [i, value] of [undefined, 'low', 'xhigh', null, undefined, 'max'].entries()) {
    const text = 'step-' + i;
    await run(text, value);
    await idle(i+1);
    await run(text, value);
    assert.equal(host.claude.sessions.length, 1);
    const sent = writer.mock.calls.at(-1)!.arguments;
    assert.deepEqual([sent[0], sent[2], sent[3]], [text,undefined,['max','low','xhigh',undefined,undefined,'max'][i]]);
    assert.equal(summary().effort, sent[3]);
    assert.equal(summary().model, model);
  }
  await assert.rejects(run('invalid', 'persistent'), { code:'unsupported' });
  assert.equal(summary().effort, 'max');
  const target: ProviderTarget = { driverId:'codex', instanceId:null, model:'gpt-5.5', history:'auto', maxChars:2048 };
  await assert.rejects(host.call('thread.previewSwitch', { threadId, target:{ ...target, effort:'max' } }), { code:'unsupported' });
  assert.equal(host.claude.sessions[0]!.alive,true);
  assert.equal(writer.mock.calls.length,6);
  await host.restart();
  assert.equal(summary().effort,'max');
  await run('after-restart');
  await idle(7);
  assert.equal(writer.mock.calls.at(-1)!.arguments[3],'max');
  const preview = await host.call('thread.previewSwitch',{ threadId,target });
  await host.call('thread.switchProvider',{ threadId,target,expectedVersion:preview.version,text:'continue',clientMessageId:'new-provider' });
  await idle(8);
  assert.equal(summary().driverId,'codex');
  assert.equal(summary().model,'gpt-5.5');
  assert.equal(summary().effort,undefined);
  assert.equal(writer.mock.calls[7]!.arguments[3],undefined);
  assert.equal(host.codex.sessions.length,1);
  assert.equal((await host.call('thread.list',{})).threads.length,1);
});

it('FR-PRV-08 · 程序不支持强度时，指定档位或清空都应在启动程序之前拒绝', async t => {
  const host = await jobHost(t);
  const {id:threadId} = await host.create();
  for (const effort of ['low', null]) {
    await assert.rejects(host.call('thread.send',{threadId,text:'ok',effort}),{code:'unsupported'});
  }
  assert.deepEqual(host.claude.sessions,[]);
});