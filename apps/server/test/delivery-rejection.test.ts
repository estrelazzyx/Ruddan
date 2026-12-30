import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { DeliveryReceipt } from '@marina/provider-core';
import { jobHost } from './job-host.ts';
import { waitFor } from './helpers.ts';
import type { FakeSession } from './fake-adapter.ts';

function delayReceipt(session: FakeSession) {
  let finish!: (receipt: DeliveryReceipt) => void;
  const receipt = new Promise<DeliveryReceipt>(r => { finish = r; });
  const calls: string[] = [];
  Object.assign(session, { writeWithReceipt: (text: string) => {
    calls.push(text);
    return receipt;
  } });
  return { calls, remove: () => Reflect.deleteProperty(session,'writeWithReceipt'),
    reject: () => finish({state:'failed', detail:'提供方明确拒绝本次写入'}) };
}

it('FR-PRV-08 · 独占实例拒绝计划请求，无执行入口、无假检查点、释放名额并保留原会话', async t => {
  const host = await jobHost(t,{},['claude'],['claude']);
  const { instance } = await host.call('provider.saveInstance',{ config:{
    driverId:'claude', label:'专用', program:process.execPath, args:[], env:{}, dataDir:null, maxConcurrentTurns:1,
  }});
  const create = async () => (await host.call('thread.create',{providerInstanceId:instance.id, cwd:host.repo, model:'claude-opus-5-5'})).thread.id;
  const a = await create(), b = await create();
  const state = (id: string) => host.app.orchestrator.getThread(id)!.status;
  await host.call('thread.send',{threadId:a,text:'first'});
  await waitFor(() => state(a)==='idle' && !!host.claude.sessions[0], '第一次完成');
  const worker = host.claude.sessions[0]!;
  const gate = delayReceipt(worker);
  await host.call('thread.send',{threadId:a,text:'plan', workMode:'plan',effort:'max', clientMessageId:'a'});
  await waitFor(() => gate.calls.length===1,'等待设置和送达');
  await host.call('thread.send',{threadId:b,text:'second'});
  assert.equal(host.claude.sessions.length,1);
  const start = host.events(a).length;
  gate.remove();
  gate.reject();
  await waitFor(() => state(a)==='failed' && state(b)==='idle', 'A 失败，B 继续');
  assert.ok(worker.alive);
  const events = host.events(a).slice(start);
  const end = events.filter(e=>e.type==='turn.end');
  assert.equal(end.length,1);
  assert.equal(end[0]!.reason,'error');
  assert.equal(end[0]!.plan,true);
  assert.equal(events.some(e=>e.type==='checkpoint.saved'),false);
  assert.equal((await host.call('thread.get',{threadId:a})).work?.plan,undefined);
  assert.deepEqual(host.claude.sessions[1]!.received,['write:second']);
  worker.report({type:'turn.ended',reason:'error'});
  assert.equal(host.events(a).slice(start).filter(e=>e.type==='turn.end').length,1);
  await host.call('thread.send',{threadId:a,text:'use default',effort:null});
  await waitFor(() => state(a)==='idle', '恢复普通回合');
  assert.deepEqual(worker.received,['write:first','write:use default']);
});

for (const situation of ['later-turn','approval','output','steer'] as const) {
  it('FR-THR-12 · 迟到的拒收不影响正在处理的回合或人工审批 · '+situation, async t => {
    const host = await jobHost(t);
    Object.assign(host.app.orchestrator.capabilities('claude')!,{supportsSteer:true});
    const {id:threadId} = await host.create();
    const state = () => host.app.orchestrator.getThread(threadId)!.status;
    const send = (text:string) => host.call('thread.send',{threadId,text,clientMessageId:text});
    await send('first');
    await waitFor(() => state()==='idle' && !!host.claude.sessions[0], '第一次完成');
    const worker = host.claude.sessions[0]!;
    if (situation==='steer') await send('hang');
    const gate = delayReceipt(worker);
    if (situation==='steer') await host.call('thread.steer',{threadId,text:'steering',clientMessageId:'steering'});
    else await send('second');
    await waitFor(() => gate.calls.length===1,'待确认消息');
    gate.remove();
    let next: ReturnType<typeof delayReceipt> | undefined;
    if (situation==='later-turn') {
      worker.finishTurn();
      next = delayReceipt(worker);
      await send('third');
      await waitFor(() => next?.calls.length===1, '新回合仍在等待提供方接收');
    } else if (situation==='approval') worker.write('ask-permission');
    else if (situation==='output') worker.report({type:'text.delta',text:'仍在执行'});
    const start = host.events(threadId).length;
    gate.reject();
    await waitFor(() => host.events(threadId).slice(start).some(e=>e.type==='message.delivery' && e.state==='failed'),'旧消息仍可见交付失败');
    assert.equal(host.events(threadId).slice(start).some(e=>e.type==='turn.end'),false);
    assert.equal(state(), situation==='approval' ? 'waiting' : 'running');
    if (next) {
      next.remove();
      worker.finishTurn();
      next.reject();
      await waitFor(() => state()==='idle', '新回合正常结束');
    }
  });
}
