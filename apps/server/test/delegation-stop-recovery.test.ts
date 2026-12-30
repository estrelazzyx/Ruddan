import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import type { DelegationTask } from '@marina/contracts';
import { jobHost } from './job-host.ts';
import { waitFor } from './helpers.ts';

async function family(t:TestContext) {
  const f=await jobHost(t);
  const parent=(await f.create()).id;
  const taskList=(id=parent)=>f.app.orchestrator.delegation!.list(id);
  const child=async (threadId:string,prompt:string)=>{
    const issued=await f.call('delegation.create',{commandId:randomUUID(),threadId,driverId:'codex',title:'同名子任务',prompt});
    const current=()=>taskList(threadId).tasks.find(x=>x.taskId===issued.task.taskId)!;
    await waitFor(()=>current().state===(prompt==='ask-permission'?'waiting':'running'),'等待原尝试');
    const id=current().childThreadId!;
    const taskId=issued.task.taskId;
    const attemptId=current().attempts[0]!.id;
    const mail={threadId,taskId,attemptId,commandId:randomUUID(),text:'请补充核对结果'};
    const send=()=>f.call('delegation.message',mail).then(v=>v.message);
    const letter=await send();
    assert.equal(letter.delivery,'pending');
    const find=()=>taskList(threadId).messages.find(m=>m.id===letter.id);
    const checkStored=async()=>{
      assert.equal(find()?.delivery,'mailbox');
      assert.equal((await send()).id,letter.id,'相同请求重放时只查回原信');
      assert.equal(f.app.orchestrator.modules.threads.queue.pending(id).length,0);
      assert.equal(f.events(id).filter(e=>e.type==='message.delivery' && e.messageId===letter.id && e.state==='failed').length,1);
    };
    return {threadId,id,taskId,attemptId,current,checkStored};
  };
  const gate=await child(parent,'ask-permission');
  const running=await child(parent,'hang');
  const nested=await child(running.id,'hang');
  const all=[gate,running,nested];
  const approval=f.app.orchestrator.store.listOpenInboxItems(gate.id)[0]!;
  assert.ok(approval);
  const states=(expected:DelegationTask['state'])=>all.every(c=>c.current().state===expected);
  const proof=async()=>{
    for(const c of all) {
      await c.checkStored();
      assert.equal(c.current().attempts.length,1);
      assert.equal(c.current().attempts[0]?.id,c.attemptId);
      assert.equal(c.current().state,'stopped');
      assert.equal(c.current().attempts[0]?.unproven,false);
      assert.equal(f.app.orchestrator.hasBackground(c.threadId),false);
    }
    assert.deepEqual(f.codex.sessions.map(s=>s.received),[['write:ask-permission'],['write:hang'],['write:hang']]);
    assert.equal(f.app.orchestrator.store.listOpenInboxItems(gate.id).some(i=>i.id===approval.id),false);
    assert.deepEqual(f.events(parent).filter(e=>e.type==='notice'&&e.completedTask),[]);
  };
  return {f,parent,gate,all,approval,states,proof};
}

it('FR-ORG-03/10/11 · 停止同名任务、等待审批的任务与孙任务，旧审批及未投递消息不能在重启后恢复执行',async t=>{
  const {f,parent,gate,approval,states,proof}=await family(t);
  await f.call('thread.send',{threadId:parent,text:'hang'});
  await waitFor(()=>f.claude.sessions[0]?.received[0]==='write:hang','来源也在运行');
  const back={threadId:gate.id,taskId:gate.taskId,attemptId:gate.attemptId,commandId:randomUUID(),text:'勿代我审批'};
  assert.equal((await f.call('delegation.message',back)).message.delivery,'pending');
  await f.call('thread.stop',{threadId:parent});
  await waitFor(()=>states('stopped'),'三项均有退出证据');
  await assert.rejects(f.call('inbox.resolve',{itemId:approval.id,response:{optionId:'allow'}}),{code:'not_found'});
  await proof();
  await f.restart();
  await proof();
  assert.equal((await f.call('delegation.message',back)).message.delivery,'mailbox');
  assert.equal(f.app.orchestrator.modules.threads.queue.pending(parent).length,0);
  assert.deepEqual(f.claude.sessions.flatMap(s=>s.received).filter(l=>l.includes('勿代我审批')),[]);
});

it('FR-ORG-03/10/11 · 无退出证据时重启，停止来源不能替代逐项核实，重复回执不重新发送',async t=>{
  const {f,parent,gate,approval,all,states,proof}=await family(t);
  await f.restart();
  assert.equal(f.app.orchestrator.store.listOpenInboxItems(gate.id).some(i=>i.id===approval.id),false);
  await assert.rejects(f.call('inbox.resolve',{itemId:approval.id,response:{optionId:'allow'}}),{code:'not_found'});
  assert.ok(states('unknown'));
  await assert.rejects(f.call('thread.stop',{threadId:parent}),{code:'no_session'});
  assert.ok(states('unknown'));
  for(const c of [...all].reverse()) {
    await c.checkStored();
    assert.ok(c.current().attempts[0]!.unproven);
    assert.ok(f.app.orchestrator.usesWorkspace(c.id));
    const input={commandId:randomUUID(),action:'confirmStopped' as const,exitCode:0,
      threadId:c.threadId,taskId:c.taskId,attemptId:c.attemptId};
    for(let n=0;n<2;n++) assert.equal((await f.call('delegation.control',input)).task.state,'stopped');
  }
  await proof();
  await f.restart();
  await proof();
});
