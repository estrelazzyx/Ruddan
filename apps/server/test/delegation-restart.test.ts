import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { jobHost } from './job-host.ts';
import { waitFor } from './helpers.ts';

async function setup(t: TestContext) {
  const f=await jobHost(t);
  const root=(await f.create()).id;
  const launch=async(threadId:string,prompt='hang')=>{
    const request={threadId,driverId:'codex',prompt,commandId:randomUUID()};
    const {task}=await f.call('delegation.create',request);
    const taskId=task.taskId;
    const current=()=>f.app.orchestrator.delegation!.list(threadId).tasks.find(a=>a.taskId===taskId)!;
    const until=(state:typeof task.state)=>waitFor(()=>current().state===state,'委派状态 '+state);
    await until(prompt==='ask-permission'?'waiting':'running');
    const child=current().childThreadId!;
    const worker=f.codex.sessions.at(-1)!;
    const action={threadId,taskId,attemptId:current().attempts[0]!.id,commandId:randomUUID()};
    const retry=()=>f.call('delegation.control',{...action,action:'retry'});
    const complete=()=>f.events(threadId).flatMap(e=>e.type==='notice' && e.completedTask?.taskId===taskId ? [e.completedTask] : []);
    return {request,taskId,child,worker,until,action,retry,current,complete};
  };
  return {f,root,launch};
}

for (const deep of [false,true]) {
  it('FR-ORG-03/10 · 失败后下游仍在等待审批，核实前不能重跑上游 · '+(deep?'多层':'两层'),async t=>{
    const {f,root,launch}=await setup(t);
    const a=await launch(root);
    const middle=deep ? await launch(a.child) : a;
    const leaf=await launch(middle.child,'ask-permission');
    const approval=f.app.orchestrator.store.listOpenInboxItems(leaf.child)[0]!;
    if (deep) {
      middle.worker.report({type:'turn.ended',reason:'error'});
      await middle.until('failed');
    }
    a.worker.report({type:'turn.ended',reason:'error'});
    await a.until('failed');
    assert.equal(leaf.current().state,'waiting');
    await assert.rejects(a.retry(),{code:'conflict'});
    assert.deepEqual(a.worker.received,['write:hang']);
    assert.deepEqual(leaf.worker.received,['write:ask-permission']);
    await f.restart();
    await leaf.until('unknown');
    await assert.rejects(f.call('inbox.resolve',{itemId:approval.id,response:{optionId:'allow'}}),{code:'not_found'});
    await assert.rejects(a.retry(),{code:'conflict'});
    assert.equal(a.current().attempts.length,1);
    await f.call('delegation.control',{...leaf.action,action:'confirmStopped',exitCode:0});
    const [once,twice]=await Promise.all([a.retry(),a.retry()]);
    assert.equal(once.task.attempts.length,2);
    assert.equal(once.task.attempts[1]?.id,twice.task.attempts[1]?.id);
    await a.until('running');
    const worker=f.codex.sessions.at(-1)!;
    worker.finishTurn();
    await a.until('completed');
    await f.restart();
    assert.equal((await a.retry()).task.state,'completed');
    assert.equal((await f.call('delegation.create',a.request)).task.attempts.length,2);
    assert.equal(f.codex.sessions.length,deep?4:3);
    assert.deepEqual(worker.received,['write:hang']);
    assert.deepEqual(a.complete(),[{taskId:a.taskId,attemptId:once.task.attempts[1]!.id}]);
  });
}

it('FR-ORG-10 · 子对话已经完成而回填尚未送出，连续重启只向父对话回填一次',async t=>{
  const {f,root,launch}=await setup(t);
  const a=await launch(root);
  await f.app.orchestrator.delegation!.close();
  a.worker.report({type:'text.delta',text:'已核对'});
  a.worker.finishTurn();
  await waitFor(()=>f.app.orchestrator.store.getThread(a.child)?.statusReason==='turn:completed','原回合已保存');
  assert.equal(a.complete().length,0);
  for (let n=0;n<2;n++) {
    await f.restart();
    const {task}=await f.call('delegation.create',a.request);
    assert.equal(task.state,'completed');
    assert.ok(task.result?.includes('已核对'));
    assert.deepEqual(a.complete(),[{taskId:a.taskId,attemptId:a.action.attemptId}]);
    assert.equal(f.app.orchestrator.hasBackground(root),false);
    assert.equal(f.codex.sessions.length,1);
    assert.deepEqual(a.worker.received,['write:hang']);
  }
});
