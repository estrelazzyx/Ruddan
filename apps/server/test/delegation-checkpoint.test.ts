import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { jobHost } from './job-host.ts';
import { waitFor } from './helpers.ts';

for (const scenario of ['worker-exit','restart','failed-turn'] as const) {
  it('FR-ORG-10 / FR-WS-07 · 子任务补存后再回填且不重跑 · '+scenario,async t=>{
    const f=await jobHost(t);
    const parent=await f.create();
    const {task}=await f.call('delegation.create',{threadId:parent.id,commandId:randomUUID(),driverId:'codex',
      title:'核验待保存',prompt:'hang',worktree:'root'});
    const row=()=>f.app.orchestrator.delegation!.list(parent.id).tasks[0]!;
    const notes=()=>f.events(parent.id).filter(e=>e.type==='notice'&&e.completedTask?.taskId===task.taskId);
    const id=task.childThreadId!, attemptId=task.attempts[0]!.id;
    await waitFor(()=>row().state==='running','收到启动证据');
    const session=f.codex.sessions[0]!;
    const directory=join(f.repo,'.git/refs/marina/checkpoints',id);
    mkdirSync(directory,{recursive:true});
    const lock=join(directory,'1.lock');
    writeFileSync(lock,'temporary');
    writeFileSync(join(f.repo,'task.md'),'first work');
    session.report({type:'text.delta',text:'保留这条结果'});
    session.report({type:'turn.ended',reason:scenario==='failed-turn'?'error':'completed'});
    await waitFor(()=>row().state==='waiting','等待补存');
    assert.match(row().reason!,/补存/);
    assert.equal(row().attempts[0]!.state,'waiting','任务与本次尝试都等待检查点');
    assert.equal(row().waitingForCheckpoint,true);
    assert.equal(notes().length,0);
    if (scenario==='worker-exit') {
      session.exit(0);
      await new Promise<void>(resolve=>setImmediate(resolve));
    } else await f.restart();
    assert.equal(row().state,'waiting','本轮已结束且只待保存，不能误报失败或状态未知');
    assert.equal(row().waitingForCheckpoint,true);
    assert.equal(row().attempts[0]!.id,attemptId);
    assert.equal(f.app.orchestrator.hasBackground(parent.id),true);
    await assert.rejects(f.call('delegation.control',{threadId:parent.id,commandId:randomUUID(),taskId:task.taskId,
      action:'retry',attemptId}),{code:'conflict'});
    assert.equal(notes().length,0);
    unlinkSync(lock);
    await f.call('checkpoint.retry',{threadId:id,turnId:'1'});
    const expected=scenario==='failed-turn'?'failed':'completed';
    await waitFor(()=>row().state===expected,'恢复实际的回合结果');
    assert.equal(f.app.orchestrator.hasBackground(parent.id),false);
    if (expected==='completed') assert.ok(row().result?.endsWith('保留这条结果'));
    else assert.equal(row().result,null);
    assert.equal(row().attempts.length,1);
    assert.equal(row().attempts[0]!.state,expected);
    assert.equal(row().waitingForCheckpoint,undefined);
    assert.equal(notes().length,expected==='completed'?1:0);
    await f.restart();
    assert.equal(row().state,expected);
    assert.equal(notes().length,expected==='completed'?1:0);
    assert.deepEqual(f.codex.sessions.map(s=>s.received),[['write:hang']]);
    assert.equal(f.claude.sessions.length,0);
  });
}

it('FR-ORG-03/10 · 停止父对话会取消后续留言，已执行的工作继续等补存',async t=>{
  const host=await jobHost(t);
  const {id}=await host.create();
  const {task}=await host.call('delegation.create',{threadId:id,commandId:randomUUID(),driverId:'codex',prompt:'hang'});
  const child=task.childThreadId!;
  const list=()=>host.app.orchestrator.delegation!.list(id);
  const status=()=>list().tasks[0]!;
  await waitFor(()=>status().state==='running','启动');
  await host.call('delegation.message',{threadId:id,commandId:randomUUID(),taskId:task.taskId,text:'不会在补存时送出'});
  const dir=join(host.repo,'.git/refs/marina/checkpoints',child);
  mkdirSync(dir,{recursive:true});
  const lock=join(dir,'1.lock');
  writeFileSync(lock,'hold');
  writeFileSync(join(host.repo,'before-stop.md'),'finished');
  host.codex.sessions[0]!.finishTurn();
  await waitFor(()=>status().waitingForCheckpoint===true,'等待检查点');
  await assert.rejects(host.call('delegation.control',{threadId:id,commandId:randomUUID(),taskId:task.taskId,
    action:'stop',attemptId:task.attempts[0]!.id}),{code:'conflict'});
  await host.call('thread.stop',{threadId:id});
  assert.equal(status().state,'waiting');
  assert.equal(list().messages[0]!.delivery,'mailbox');
  unlinkSync(lock);
  await host.call('checkpoint.retry',{threadId:child,turnId:'1'});
  await waitFor(()=>status().state==='completed','已完成的回合只回填结果');
  assert.equal(host.events(id).filter(e=>e.type==='notice' && e.completedTask).length,1);
  assert.deepEqual(host.codex.sessions[0]!.received,['write:hang']);
});
