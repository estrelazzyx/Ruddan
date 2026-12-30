// FR-GIT-05 / FR-ORG-01..03。真实临时 Git 与委派，用回环夹具代替代码托管和智能体。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import type { PullRequest } from '@marina/contracts';
import { jobHost } from './job-host.ts';
import { local } from './provider-fixture.ts';
import { waitFor } from './helpers.ts';

const url = 'https://github.com/example/demo/pull/42';
const pr: PullRequest = {
  url, id: '42', title:'子任务的 PR', state:'open', checks:'pending', hasConflicts:false,
  snapshot:{id:'review-42', head:'a'.repeat(40), at: 1234, checks:[], comments:[], incomplete:[],
    reviewIds:[], requiredPassed:false, inMergeQueue:false},
};

async function fixture(t: TestContext, beforeRead?: () => Promise<void>) {
  let reads = 0;
  const host = await jobHost(t,{readWatchedPr:async prior=>{
    reads++;
    await beforeRead?.();
    return {...prior, hasConflicts:true, snapshot:{...prior.snapshot!,id:randomUUID(),at:Date.now()}};
  }});
  const parent = await host.create();
  const delegate = async (threadId:string) => {
    const {task} = await host.call('delegation.create',{ threadId, driverId:'codex', commandId:randomUUID(),
      prompt:'复核合并请求',worktree:'new' });
    const row = () => host.app.orchestrator.delegation!.list(threadId).tasks.find(item=>item.taskId===task.taskId)!;
    await waitFor(()=>row().state==='completed','等待委派结束');
    return row().childThreadId!;
  };
  const child = await delegate(parent.id);
  const link = (id:string) => host.app.orchestrator.store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(id,JSON.stringify(pr));
  link(child);
  const start = (threadId:string) => ({threadId,url,action:'start' as const,snapshotId:pr.snapshot!.id,maxWakes:4,maxFailures:3});
  const status = (threadId:string) => host.call('git.prWatch',{threadId,url,action:'status'});
  return {host, child, parent:parent.id, start, status, link, delegate, reads:()=>reads};
}

it('FR-GIT-05 · 不得为已委派的子任务单独开启 PR 监视',async t=>{
  const {host,child,start,status}=await fixture(t);
  await assert.rejects(host.call('git.prWatch',start(child)), {code:'unsupported'});
  assert.equal((await status(child)).state,'off');
});

it('FR-GIT-05 · 更新前误登记在子任务上的监视重启后不能再自动唤醒它',async t=>{
  const {host,child,parent,link,start,status,reads}=await fixture(t);
  link(parent);
  await host.call('git.prWatch',start(parent));
  const db=host.app.orchestrator.store.db.raw;
  db.prepare('INSERT INTO pr_watch SELECT ?,data FROM pr_watch WHERE thread_id=?').run(child,parent);
  await host.call('git.prWatch',{threadId:parent,url,action:'stop'});
  await host.restart();
  await host.app.ctx.prWatch.tick();
  const old=await status(child);
  const opened=old.state;
  const sent=host.events(child).filter(e=>e.type==='user.message' && e.text.includes('PR 自动监视'));
  assert.deepEqual({opened,reads:reads(),sent:sent.length},{opened:'paused',reads:0,sent:0});
  assert.equal(old.reason,'parent');
  assert.equal(old.maxWakes,4);
  assert.equal(old.maxFailures,3);
});

it('FR-GIT-05 · 本机明确确认接收方，仅唤醒最高层主对话，重启后按原 PR 去重',async t=>{
  const {host,child,parent,link,start,status,reads,delegate}=await fixture(t);
  const second=await delegate(child);
  link(second);
  const supervisor=(await status(second)).wakeParent;
  assert.deepEqual(supervisor,{threadId:parent,title:host.app.orchestrator.getThread(parent)!.title,available:true});
  const req={...start(second),wakeThreadId:parent};
  const paired={...local,sessionId:'controller'};
  await assert.rejects(host.call('git.prWatch',req,paired),{code:'permission_denied'});
  await assert.rejects(host.call('git.prWatch',{...req,action:'status'},paired),{code:'permission_denied'});
  for (const wrong of [child,second,(await host.create()).id]) {
    await assert.rejects(host.call('git.prWatch',{...req,wakeThreadId:wrong}),{code:'conflict'});
  }
  assert.equal((await host.call('git.prWatch',req)).state,'watching');
  assert.ok(host.app.ctx.prWatch.usesWorkspace(parent));
  await assert.rejects(host.call('git.prWatch',{...start(child),wakeThreadId:parent}),{code:'conflict'});
  await host.restart();
  assert.equal(reads(),0);
  await host.app.ctx.prWatch.tick();
  await waitFor(()=>host.claude.sessions.some(s=>s.received.some(m=>m.includes('PR 自动监视'))),'主对话收到 PR 摘要');
  await host.app.ctx.prWatch.tick();
  assert.equal(reads(),2);
  const messages=(id:string)=>host.events(id).filter(e=>e.type==='user.message' && e.text.includes('PR 自动监视'));
  assert.equal(messages(parent).length,1);
  const first=messages(parent)[0]!;
  assert.ok(first.type==='user.message');
  assert.match(first.text,/出现合并冲突.*委派子任务 #1\/#1 的 PR #42/);
  assert.doesNotMatch(first.text,/子任务的 PR|https?:\/\//);
  assert.equal(messages(child).length,0);
  assert.equal(messages(second).length,0);
  assert.equal((await status(second)).wakes,1);
  await host.call('git.prWatch',{threadId:second,url,action:'stop'});
  assert.equal(host.app.ctx.prWatch.usesWorkspace(parent),false);
  await host.app.ctx.prWatch.tick();
  assert.equal(reads(),2);
});

it('FR-GIT-05 · 读取期间主对话切换模式，迟到的冲突不得唤醒任何线程',async t=>{
  let release!: () => void;
  const hold = new Promise<void>(resolve=>{release=resolve;});
  const {host,child,parent,start,status,reads}=await fixture(t,()=>hold);
  const req={...start(child),wakeThreadId:parent};
  await host.call('git.prWatch',req);
  const tick=host.app.ctx.prWatch.tick();
  try {
    await waitFor(()=>reads()===1,'PR 读取已开始');
    await host.call('thread.setMode',{threadId:parent,mode:'autoAcceptEdits'});
    assert.equal((await status(child)).reason,'mode');
    await assert.rejects(host.call('git.prWatch',req),{code:'unsupported'});
    await host.call('thread.setMode',{threadId:parent,mode:'supervised'});
  } finally { release(); await tick; }
  await host.app.ctx.prWatch.tick();
  assert.equal(reads(),1);
  assert.equal((await status(child)).state,'paused');
  assert.equal((await status(child)).pending,false);
  assert.equal(host.claude.sessions.length,0);
  assert.deepEqual(host.codex.sessions[0]?.received,['write:复核合并请求']);
  await host.call('git.prWatch',req);
  await host.call('thread.archive',{threadId:parent});
  assert.equal((await status(child)).state,'off');
  assert.equal((await status(child)).wakeParent?.available,false);
  await assert.rejects(host.call('git.prWatch',req),{code:'unsupported'});
  await host.restart();
  await host.app.ctx.prWatch.tick();
  assert.equal(reads(),1);
});

it('FR-GIT-05 · 主对话有待用户批准的操作时合并事件，不代答，不发给子任务',async t=>{
  const {host,child,parent,start,status}=await fixture(t);
  await host.call('git.prWatch',{...start(child),wakeThreadId:parent});
  await host.call('thread.send',{threadId:parent,clientMessageId:randomUUID(),text:'ask-permission'});
  const pending=()=>host.app.orchestrator.store.listOpenInboxItems(parent);
  await waitFor(()=>pending().length===1,'主对话收到审批');
  await host.app.ctx.prWatch.tick();
  await host.app.ctx.prWatch.tick();
  assert.equal((await status(child)).pending,true);
  assert.equal((await status(child)).wakes,0);
  assert.equal(pending().length,1);
  assert.deepEqual(host.claude.sessions[0]?.received,['write:ask-permission']);
  assert.deepEqual(host.codex.sessions[0]?.received,['write:复核合并请求']);
  await host.call('git.prWatch',{threadId:child,url,action:'stop'});
  assert.equal((await status(child)).state,'off');
});
