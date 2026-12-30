import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import type { DelegateTaskInput, DelegationTask } from '@marina/contracts';
import { git } from '../src/workspace/test-helpers.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';
import { local } from './provider-fixture.ts';

async function project(t: TestContext) {
  const f=await jobHost(t);
  const parent=async ()=>(await f.call('thread.create',{
    title:'在工作树内委派',driverId:'claude',command:['claude'],projectRoot:f.repo,worktree:'new',
  })).thread;
  const give=async (id:string,worktree:DelegateTaskInput['worktree'],prompt='复核当前目录')=>
    (await f.call('delegation.create',{threadId:id,commandId:randomUUID(),driverId:'codex',prompt,worktree})).task;
  const read=(task:DelegationTask)=>f.app.orchestrator.delegation!.list(task.parentThreadId).tasks.find(r=>r.taskId===task.taskId)!;
  const done=async(task:DelegationTask)=>{
    await waitFor(()=>!['starting','running'].includes(read(task).state),'处理完本次任务');
    return read(task);
  };
  const retry=async(task:DelegationTask)=>(await f.call('delegation.control',{
    threadId:task.parentThreadId,taskId:task.taskId,attemptId:task.attempts.at(-1)!.id,action:'retry',commandId:randomUUID(),
  })).task;
  return {f,parent,give,read,done,retry};
}

it('FR-ORG-01 · 默认共用的目录应包含父工作树中尚未提交的内容',async t=>{
  const {f,parent,give,done}=await project(t);
  const p=await parent();
  writeFileSync(join(p.cwd,'README.md'),'parent-uncommitted');
  writeFileSync(join(f.repo,'README.md'),'other-root');
  const same=await done(await give(p.id,undefined));
  const preview=await f.call('workspace.preview',{threadId:same.childThreadId!,path:'README.md'});
  assert.equal(preview.kind==='text' && preview.text,'parent-uncommitted');
  const root=await done(await give(p.id,'root'));
  const fresh=await done(await give(p.id,'new'));
  const result=[same,root,fresh].map((task,i)=>{
    const child=f.app.orchestrator.getThread(task.childThreadId!)!;
    const cwd=f.codex.sessions[i]!.input.cwd;
    return [task.worktree,task.state,child.cwd===cwd,cwd===p.cwd?'parent':cwd===f.repo?'root':'new',readFileSync(join(cwd,'README.md'),'utf8').trim()];
  });
  assert.deepEqual(result,[['parent','completed',true,'parent','parent-uncommitted'],
    ['root','completed',true,'root','other-root'],['new','completed',true,'new','hello']]);
});

it('FR-ORG-10 · 未批准安装命令时不应消耗智能体的启动失败额度',async t=>{
  const {f,give,done,retry}=await project(t);
  const p=await f.create();
  const install=[process.execPath,'-e',"require('node:fs').appendFileSync('setup.txt','ready')"];
  writeFileSync(join(f.repo,'marina.json'), JSON.stringify({install}));
  let task=await done(await give(p.id,'new'));
  const threadId=task.childThreadId!;
  const child=()=>f.app.orchestrator.getThread(threadId)!;
  const info=await f.call('workspace.installInfo',{threadId});
  assert.equal(info.state,'pending-approval');
  const original=task.attempts[0]!.id;
  const controller={...local,sessionId:'paired-controller',scopes:['thread:read','thread:write','terminal:operate'] as const};
  const viewer={...controller,scopes:['thread:read'] as const};
  const pairedTask=async (con: typeof controller | typeof viewer)=>
    (await f.call('delegation.list',{threadId:p.id},con)).tasks.find(r=>r.taskId===task.taskId)!;
  assert.equal((await pairedTask(controller)).installReady,undefined);
  await assert.rejects(f.call('workspace.installInfo',{threadId},controller),{code:'permission_denied'});
  assert.equal(task.waitingForInstall,true);
  assert.equal(task.attempts.length,1);
  assert.equal(f.app.orchestrator.hasBackground(p.id),true);
  await assert.rejects(f.call('thread.send',{threadId,text:'先执行其他任务'}),{code:'conflict'});
  await assert.rejects(f.call('thread.retry',{threadId}),{code:'conflict'});
  await assert.rejects(f.call('delegation.message',{threadId:p.id,taskId:task.taskId,
    commandId:randomUUID(),text:'改派'}),{code:'conflict'});
  await assert.rejects(give(threadId,'root'),{code:'conflict'});
  await f.restart();
  const approve=(version:string,command:string[])=>f.call('project.approveCommand',{
    threadId,projectRoot:f.repo,kind:'install',command,expectedVersion:version,
  });
  for (let i=0;i<3;i++) await assert.rejects(retry(task),{code:'conflict'});
  task=await done(task);
  assert.deepEqual([task.state,task.consecutiveStartFailures,task.attempts.length], ['waiting',0,1]);
  assert.equal(f.codex.sessions.length,0);
  assert.equal(existsSync(join(child().cwd,'setup.txt')),false);
  const changed=[...install.slice(0,2),"require('node:fs').appendFileSync('setup.txt','v2')"];
  writeFileSync(join(f.repo,'marina.json'),JSON.stringify({install:changed}));
  await assert.rejects(approve(info.version,install),{code:'conflict'});
  const current=await f.call('workspace.installInfo',{threadId});
  const approval={threadId,projectRoot:f.repo,kind:'install' as const,command:changed,expectedVersion:current.version};
  await assert.rejects(f.call('project.approveCommand',approval,controller),{code:'permission_denied'});
  await approve(current.version,changed);
  assert.equal((await pairedTask(viewer)).installReady,undefined);
  const active=await pairedTask(controller);
  assert.equal(active.installReady,true);
  assert.equal(active.reason,null);
  assert.equal(JSON.stringify(active).includes('setup.txt'),false);
  assert.equal(f.codex.sessions.length,0);
  const input={threadId:p.id,taskId:task.taskId,attemptId:original,action:'retry' as const,commandId:randomUUID()};
  await assert.rejects(f.call('delegation.control',input,viewer),{code:'permission_denied'});
  writeFileSync(join(f.repo,'marina.json'),JSON.stringify({install}));
  assert.equal((await pairedTask(controller)).installReady,undefined);
  await assert.rejects(f.call('delegation.control',input,controller),{code:'conflict'});
  assert.equal(f.codex.sessions.length,0);
  writeFileSync(join(f.repo,'marina.json'),JSON.stringify({install:changed}));
  await Promise.all([f.call('delegation.control',input,controller),f.call('delegation.control',input,controller)]);
  const final=await done(task);
  assert.equal(final.state,'completed');
  assert.deepEqual(final.attempts.map(a=>a.id),[original]);
  assert.equal(final.waitingForInstall,undefined);
  assert.equal(readFileSync(join(child().cwd,'setup.txt'),'utf8'),'v2');
  assert.equal(existsSync(join(f.repo,'setup.txt')),false);
  assert.equal(f.codex.sessions.length,1);
  assert.deepEqual(f.codex.sessions[0]!.received,['write:复核当前目录']);
  assert.equal(f.app.orchestrator.hasBackground(p.id),false);
  assert.equal(f.events(p.id).filter(e=>e.type==='notice' && e.completedTask?.attemptId===original).length,1);
});

it('FR-ORG-03 · 安装待批准时停止主对话，原尝试不能再启动或误记为未知',async t=>{
  const {f,give,done,retry}=await project(t);
  writeFileSync(join(f.repo,'marina.json'), JSON.stringify({install:[process.execPath,'--version']}));
  const p=await f.create();
  const task=await done(await give(p.id,'new'));
  assert.equal(task.waitingForInstall,true);
  await f.call('thread.stop',{threadId:p.id});
  assert.equal((await done(task)).state,'stopped');
  await f.restart();
  await assert.rejects(retry(task),{code:'conflict'});
  assert.equal(f.app.orchestrator.hasBackground(p.id),false);
  assert.equal(f.codex.sessions.length,0);
});

it('FR-ORG-01/FR-WS-03 · 共享树仅一条登记，子任务归档不会释放仍在使用的目录，清理后不得复用路径',async t=>{
  const {f,parent,done,give}=await project(t);
  const owner=await parent();
  const task=await done(await give(owner.id,'parent'));
  const threadId=task.childThreadId!;
  const child=()=>f.app.orchestrator.getThread(threadId)!;
  const tree=()=>f.app.orchestrator.modules.workspace.getWorktree(owner.id)!;
  const get=async ()=>(await f.call('git.worktrees',{threadId:owner.id})).worktrees[0]!;
  assert.equal(child().projectId,owner.projectId);
  assert.equal(child().workspace,'worktree');
  assert.equal(child().branch,owner.branch);
  assert.equal(child().sharedWorktree,true);
  assert.equal(f.app.orchestrator.getThread(owner.id)!.sharedWorktree,true);
  assert.equal((await f.call('git.worktrees',{})).worktrees.length,1);
  assert.equal((await f.call('git.worktrees',{threadId})).worktrees.length,0);
  assert.equal((await f.call('workspace.installInfo',{threadId})).state,'not-needed');
  const attemptCleanup=()=>f.call('git.cleanupWorktree',{threadId,confirm:true,expectedVersion:'1'.repeat(64)});
  await assert.rejects(attemptCleanup(),{code:'not_found'});
  await f.restart();
  assert.equal(child().branch,owner.branch);
  const workspace=f.app.orchestrator.modules.workspace;
  const tracked=join(owner.cwd,'README.md');
  for (const id of [threadId,owner.id]) {
    const point=workspace.captureCheckpoint(id,owner.cwd,{allowEmpty:true});
    assert.ok(point.ok && !point.skipped);
    writeFileSync(tracked,'未确认回滚 '+id);
    const result=workspace.rollback(id,point.checkpoint.seq,{providerCanRollback:true,cwd:owner.cwd});
    assert.ok(!result.ok && result.code==='shared-worktree');
    assert.equal(readFileSync(tracked,'utf8'),'未确认回滚 '+id);
  }
  git(owner.cwd,['restore','README.md']);
  const grand=await done(await give(threadId,'parent'));
  const nested=grand.childThreadId!;
  assert.equal(f.app.orchestrator.getThread(nested)!.cwd,owner.cwd);
  assert.equal((await f.call('git.worktrees',{})).worktrees.length,1);
  await f.call('thread.archive',{threadId:nested});
  assert.equal(tree().archivedAt,null);
  writeFileSync(join(owner.cwd,'reviewed.md'),'done');
  git(owner.cwd,['add','reviewed.md']);
  git(owner.cwd,['commit','-q','-m','共享任务的提交']);
  git(f.repo,['merge','--ff-only','-q',tree().branch]);
  await f.call('thread.archive',{threadId:owner.id,keepWorktree:true});
  await f.restart();
  assert.equal((await get()).cleanupBlocked,'shared');
  assert.ok(tree().archivedAt);
  await f.call('thread.archive',{threadId});
  const record=await get();
  assert.ok(record.cleanupVersion,record.cleanupBlocked);
  await f.call('git.cleanupWorktree',{threadId:owner.id,confirm:true,expectedVersion:record.cleanupVersion});
  assert.equal(existsSync(owner.cwd),false);
  assert.equal(readFileSync(join(f.repo,'reviewed.md'),'utf8'),'done');
  assert.equal(child().branch,null);
  mkdirSync(owner.cwd);
  writeFileSync(join(owner.cwd,'README.md'),'another');
  await assert.rejects(f.call('workspace.preview',{threadId,path:'README.md'}),{code:'conflict'});
  await f.call('thread.archive',{threadId,archived:false});
  await assert.rejects(f.call('thread.send',{threadId,text:'不要使用后来出现的目录'}),{code:'conflict'});
  assert.equal(f.codex.sessions.length,2);
});

it('FR-ORG-01 · 解析程序期间工作树已更换，委派不落入同名目录或另一个项目',async t=>{
  const {f,parent,done,give}=await project(t);
  const p=await parent();
  const before=join(f.dir,'old-tree');
  const block=f.pauseNextLaunch();
  const result=give(p.id,'parent');
  try {
    await waitFor(block.entered,'已开始解析程序');
    renameSync(p.cwd,before);
    mkdirSync(p.cwd);
    writeFileSync(join(p.cwd,'README.md'),'another');
  } finally { block.release(); }
  const task=await done(await result);
  assert.equal(task.state,'failed');
  assert.equal(task.childThreadId,null);
  assert.equal(f.codex.sessions.length,0);
  await assert.rejects(give(p.id,'parent'),{code:'conflict'});
  await assert.rejects(f.raw('delegation.create',{threadId:p.id,driverId:'codex',commandId:randomUUID(),
    prompt:'提交时不能指定另一个目录',worktree:'parent',cwd:f.repo}),{code:'invalid_params'});
});

it('FR-ORG-01/FR-WS-11 · 未就绪的主对话不能让委派绕过项目安装',async t=>{
  const {f,parent,give}=await project(t);
  writeFileSync(join(f.repo,'marina.json'),JSON.stringify({install:[process.execPath,'--version']}));
  const p=await parent();
  await assert.rejects(give(p.id,'parent'),{code:'conflict'});
  assert.equal(f.codex.sessions.length,0);
  assert.equal(f.app.orchestrator.delegation!.list(p.id).tasks.length,0);
  assert.equal((await f.call('workspace.installInfo',{threadId:p.id})).state,'pending-approval');
});
