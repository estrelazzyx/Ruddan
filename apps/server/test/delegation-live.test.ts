import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DelegationControl, DelegationTask } from '@marina/contracts';
import { local } from './provider-fixture.ts';
import { jobHost } from './job-host.ts';
import { waitFor } from './helpers.ts';

type Host = Awaited<ReturnType<typeof jobHost>>;
function steps(f: Host, threadId: string) {
  const list = () => f.app.orchestrator.delegation!.list(threadId);
  const byId = (id: string) => list().tasks.find(row => row.taskId === id)!;
  const start = async (prompt: string, worktree: 'root'|'new' = 'root', commandId = randomUUID()) =>
    (await f.call('delegation.create',{ threadId, commandId, driverId:'codex', prompt, model:'test-model', worktree })).task;
  const control = async (task: DelegationTask, action: DelegationControl['action'], exitCode?: number) =>
    (await f.call('delegation.control',{ threadId, commandId:randomUUID(), action, exitCode,
      taskId: task.taskId, attemptId:task.attempts.at(-1)!.id })).task;
  const expect = async (task: DelegationTask, state: DelegationTask['state']) => {
    await waitFor(() => byId(task.taskId).state === state, state + ' ' + (byId(task.taskId)?.reason ?? byId(task.taskId)?.state));
    return byId(task.taskId);
  };
  return { start, control, list, byId, expect };
}

it('FR-ORG-01/02/10 · Claude 父线程到独立工作树，重投与重启只完成一次，正文不自动执行',async t=>{
  const f = await jobHost(t);
  const parent = await f.create();
  const s = steps(f,parent.id);
  const key = randomUUID();
  const [first,duplicate] = await Promise.all([s.start('复核差异','new',key),s.start('复核差异','new',key)]);
  assert.equal(first.taskId,duplicate.taskId);
  assert.equal(first.taskNumber,1);
  assert.equal(duplicate.taskNumber,1);
  const task = await s.expect(first,'completed');
  assert.equal(task.result,'复核差异');
  const child = f.app.orchestrator.getThread(task.childThreadId!)!;
  assert.equal(child.mode,'supervised');
  assert.equal(child.workspace,'worktree');
  assert.equal(child.driverId,'codex');
  assert.equal(child.model,'test-model');
  assert.notEqual(child.cwd,parent.cwd);
  assert.equal((await f.call('delegation.list',{threadId:child.id})).parent!.parentThreadId,parent.id);
  assert.equal(f.app.orchestrator.hasBackground(parent.id),false);
  await assert.rejects(s.start('另一项','new',key),{code:'conflict'});
  await f.restart();
  assert.equal((await s.start('复核差异','new',key)).taskId,task.taskId);
  assert.equal(s.list().tasks.length,1);
  assert.equal(f.codex.sessions.length,1);
  assert.equal(f.claude.sessions.length,0);
  const notices=f.events(parent.id).filter(p=>p.type==='notice' && p.message.includes('已完成') && p.completedTask?.attemptId===task.attempts[0]!.id);
  assert.equal(notices.length,1);
  assert.ok(notices.some(e=>e.type==='notice' && e.message.includes('#1 · 复核差异')));
  assert.equal(s.list().tasks[0]!.taskNumber,1);
  assert.equal((await f.call('thread.get',{threadId:child.id})).thread.taskNumber,1);
  const another = await s.expect(await s.start('复核差异'),'completed');
  assert.equal(another.taskNumber,2);
  const next = await f.create();
  const other = steps(f,next.id);
  assert.equal((await other.expect(await other.start('复核差异'),'completed')).taskNumber,1);
  assert.equal(s.byId(task.taskId).taskNumber,1);
});

it('FR-ORG-03/11 · 协作消息不能批准待办或提高权限，人工处理后只投递一次', async t=>{
  const f=await jobHost(t);
  const parent=await f.create();
  const s=steps(f,parent.id);
  const job=await s.expect(await s.start('ask-permission'),'waiting');
  const child=job.childThreadId!;
  assert.equal(f.app.orchestrator.hasBackground(parent.id),true);
  const [approval]=f.app.orchestrator.store.listOpenInboxItems(child);
  const session=f.codex.sessions[0]!;
  await assert.rejects(f.call('thread.setMode',{threadId:child,mode:'fullAccess'}),{code:'permission_denied'});
  const msg={threadId:parent.id,taskId:job.taskId,text:'按新标准检查',commandId:randomUUID()};
  const first=await f.call('delegation.message',msg);
  assert.equal((await f.call('delegation.message',msg)).message.id,first.message.id);
  assert.deepEqual(session.received,['write:ask-permission']);
  await f.call('inbox.resolve',{itemId:approval!.id,response:{optionId:'deny'}});
  assert.match(session.received.at(-1)!,/^respond:.*:deny$/);
  session.finishTurn();
  await waitFor(()=>s.list().messages[0]?.delivery==='delivered','协作消息送达');
  assert.equal(session.received.filter(text=>text.includes('按新标准检查')).length,1);
  await s.expect(job,'completed');
  await f.call('delegation.message',{...msg,threadId:child,commandId:randomUUID(),text:'反馈给父对话'});
  await waitFor(()=>f.claude.sessions[0]?.received[0]?.includes('反馈给父对话')===true,'父对话收到反馈');
  assert.equal(s.list().messages.length,2);
});

it('FR-ORG-03 · 停止父对话按子树结束，不允许归档在用工作区',async t=>{
  const f=await jobHost(t);
  const {id}=await f.create();
  const s=steps(f,id);
  const one=await s.expect(await s.start('hang'),'running');
  const nested=steps(f,one.childThreadId!);
  const two=await nested.expect(await nested.start('hang'),'running');
  assert.equal(two.parentTaskId,one.taskId);
  await assert.rejects(f.call('thread.archive',{threadId:id}),{code:'conflict'});
  await f.call('thread.stop',{threadId:id});
  await nested.expect(two,'stopped');
  await s.expect(one,'stopped');
  assert.deepEqual(f.codex.sessions.map(row=>row.alive),[false,false]);
  assert.equal(f.app.orchestrator.hasBackground(id),false);
});

it('FR-ORG-10 · 仅连续启动失败计入熔断，旧尝试不能控制新任务，复位不自动执行',async t=>{
  const f=await jobHost(t);
  const {id}=await f.create();
  const s=steps(f,id);
  f.codex.failNextSpawn=true;
  const first=await s.expect(await s.start('继续'),'failed');
  assert.equal(first.consecutiveStartFailures,1);
  f.codex.failNextSpawn=true;
  const second=await s.expect(await s.control(first,'retry'),'failed');
  await assert.rejects(s.control(first,'retry'),{code:'conflict'});
  f.codex.failNextSpawn=true;
  const open=await s.expect(await s.control(second,'retry'),'circuitOpen');
  assert.equal(open.consecutiveStartFailures,3);
  await assert.rejects(s.control(open,'retry'),{code:'conflict'});
  await assert.rejects(f.call('thread.send',{threadId:open.childThreadId!,text:'重新发送'}),{code:'conflict'});
  await f.restart();
  const reset=await s.control(open,'reset');
  assert.equal(reset.state,'pending');
  assert.equal(f.codex.sessions.length,0);
  const done=await s.expect(await s.control(reset,'retry'),'completed');
  assert.equal(done.attempts.length,4);
  const starts=f.events(id).flatMap(p=>p.type==='background.started' && p.delegation?[p.delegation]:[]);
  assert.equal(done.taskNumber, 1);
  assert.deepEqual(starts,done.attempts.map(a=>({taskId:done.taskId,attemptId:a.id})));
  assert.equal(done.consecutiveStartFailures,0);
  assert.equal(f.codex.sessions.length,1);
  const turnFailed=await s.expect(await s.start('fail'),'failed');
  assert.equal(turnFailed.consecutiveStartFailures,0);
});

it('FR-ORG-10 · 重启没有退出证据就保留未知状态与工作区，不重启、重发或猜测成功',async t=>{
  const f=await jobHost(t);
  const {id}=await f.create();
  const s=steps(f,id);
  const job=await s.expect(await s.start('hang'),'running');
  await f.restart();
  const current=s.byId(job.taskId);
  assert.equal(current.state,'unknown');
  const child = job.childThreadId!;
  assert.equal((await f.call('delegation.list',{threadId:child})).createBlocked,'ancestor');
  await assert.rejects(steps(f,child).start('不应创建'),{code:'conflict'});
  assert.equal(current.attempts[0]!.unproven,true);
  assert.equal(f.app.orchestrator.usesWorkspace(job.childThreadId!),true);
  assert.equal(f.app.orchestrator.hasBackground(id),true);
  await assert.rejects(s.control(current,'retry'),{code:'conflict'});
  await assert.rejects(s.control(current,'confirmStopped'),{code:'conflict'});
  const resolved=await s.control(current,'confirmStopped',0);
  assert.equal(resolved.state,'stopped');
  assert.equal(f.app.orchestrator.hasBackground(id),false);
  assert.equal(f.codex.sessions.length,1);
});

it('委派限制 · 不执行自带命令，不接受访客或缺少终端权限的设备，不接受保留的派发编号',async t=>{
  const f=await jobHost(t);
  const {id:threadId}=await f.create();
  const value={threadId,driverId:'codex',prompt:'执行',commandId:randomUUID()};
  assert.equal((await f.call('delegation.list',{threadId})).createBlocked,null);
  const reader=await f.call('delegation.list',{threadId},{...local,scopes:['thread:read']});
  assert.equal('createBlocked' in reader,false);
  await assert.rejects(f.raw('delegation.create',{...value,command:['other']}),{code:'invalid_params'});
  await assert.rejects(f.raw('delegation.list',{threadId},{...local,restrictToThread:threadId}),{code:'permission_denied'});
  await assert.rejects(f.raw('delegation.create',value,{...local,scopes:['thread:read','thread:write']}),{code:'permission_denied'});
  await assert.rejects(f.call('thread.send',{threadId,text:'执行',clientMessageId:'rd-mail-example'}),{code:'invalid_params'});
  assert.equal(steps(f,threadId).list().tasks.length,0);
  await f.call('thread.archive',{threadId});
  assert.equal((await f.call('delegation.list',{threadId})).createBlocked,'archived');
  await assert.rejects(f.call('delegation.create',value),{code:'conflict'});
});

it('同一回合一项启动失败，另一项成功不会把父对话标为就绪；重试失败项后正常恢复', async t=>{
  const f=await jobHost(t);
  const {id}=await f.create();
  const s=steps(f,id);
  const state=()=>f.app.orchestrator.getThread(id)?.statusReason;
  await f.call('thread.send',{threadId:id,text:'开始核对'});
  await waitFor(()=>state()==='turn:completed','父对话首次完成');
  const slow=await s.expect(await s.start('hang'),'running');
  assert.equal(state(),'background:running');
  f.codex.failNextSpawn=true;
  const failed=await s.expect(await s.start('重试后完成'),'failed');
  assert.equal(state(),'background:running');
  f.codex.sessions[0]!.finishTurn();
  await s.expect(slow,'completed');
  assert.equal(state(),'background:incomplete');
  const fixed=await s.expect(await s.control(failed,'retry'),'completed');
  assert.equal(state(),'turn:completed');
  const ids = f.events(id).flatMap(e=>e.type==='notice' && e.completedTask?[e.completedTask]:[]);
  assert.deepEqual(ids, [slow,fixed].map(task=>({taskId:task.taskId,attemptId:task.attempts.at(-1)!.id})));
});

it('切换智能体不能借用委派和机器人保留的投递标识',async t=>{
  const f=await jobHost(t);
  const {id:threadId}=await f.create();
  for(const id of ['rd-task-send-id','rd-im-create-id','rd-mail-id']) {
    await assert.rejects(f.raw('thread.switchProvider',{threadId,clientMessageId:id,text:'继续'}),/保留/);
  }
});

it('取消仍在解析程序的子任务，无多余工作树、对话或自动启动，旧请求重发不复活任务',async t=>{
  const f=await jobHost(t);
  const {id}=await f.create();
  const s=steps(f,id);
  const gate=f.pauseNextLaunch();
  const command=randomUUID();
  const creating=s.start('检查取消','new',command);
  try {
    await waitFor(gate.entered,'开始解析子任务程序');
    const task=s.list().tasks[0]!;
    assert.equal(task.state,'starting');
    assert.equal((await s.control(task,'stop')).state,'stopped');
    assert.equal(s.list().tasks[0]!.attempts[0]!.unproven,false);
  } finally {gate.release();}
  const cancelled=await creating;
  assert.equal(cancelled.state,'stopped');
  assert.equal(cancelled.childThreadId,null);
  assert.equal((await s.start('检查取消','new',command)).state,'stopped');
  assert.equal(f.app.orchestrator.listThreads().length,1);
  assert.equal(f.app.orchestrator.hasBackground(id),false);
  assert.equal(f.app.orchestrator.modules.workspace.listWorktrees().length,0);
  assert.equal(f.codex.sessions.length,0);
});
