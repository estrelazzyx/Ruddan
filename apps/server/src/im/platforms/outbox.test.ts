/** Real local commands and durable queues. No credentials or HTTP calls leave this process. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { setImmediate as nextTask } from 'node:timers/promises';
import { GENERIC_NOTICE, signSlack } from '@marina/im-gateway';
import { jobHost } from '../../../test/job-host.ts';
import { waitFor } from '../../../test/helpers.ts';

const telegram = { botToken:'321:local', secret:'fake-header' };
const slack = { botToken:'example', secret:'fake-slack' };
const ok = () => Response.json({ok:true});
type Post = { host:string; body:string; signal:AbortSignal };

async function fixture(t: TestContext, intercept: (post:Post) => Promise<Response> | Response = ok, privacy=false) {
  const posts:Post[]=[];
  const f=await jobHost(t, { imFetch: async (url,init)=>{
    const {hostname:host}=new URL(String(url));
    assert.ok(init?.signal);
    const post={host,body:String(init.body),signal:init.signal};
    posts.push(post);
    return intercept(post);
  }});
  const bots=()=>f.app.ctx.bots;
  const register=async (platform:'telegram'|'slack')=>{
    const {binding}=await f.call('im.save',{commandId:randomUUID(),credentials:platform==='telegram'?telegram:slack,
      binding:{name:platform,platform,projectId:f.repo,environmentId:f.app.getStatus().environmentId,
        driverId:'claude',chatIds:['123'],senderIds:['17'],approverIds:['25'],enabled:true,privacy,locale:'zh'}});
    return binding;
  };
  const binding=await register('telegram');
  let n=0;
  const post=(text:string,actor=17)=>{
    const body=Buffer.from(JSON.stringify({update_id:++n,message:{from:{id:actor},chat:{id:123},text:'ruddan '+text}}));
    assert.equal(bots().receive(binding.id,{headers:{'x-telegram-bot-api-secret-token':telegram.secret},body}).status,200);
  };
  const recent=()=>bots().repo.list('').recent;
  const settled=()=>waitFor(()=>!recent().some(row=>row.state==='working'||row.state==='queued'),'投递结束');
  const notice=(action:string)=>recent().find(row=>row.direction==='out'&&row.action===action);
  const retry=(deliveryId:string)=>f.call('im.retry',{id:binding.id,expectedRevision:binding.revision,deliveryId});
  const item=()=>f.app.orchestrator.store.listOpenInboxItems()[0]!;
  const answer=()=>f.call('inbox.resolve',{itemId:item().id,response:{optionId:item().kind==='approval'?'deny':'b'}});
  const run=async (prompt='ask-permission')=>{
    post('run '+prompt);
    await waitFor(()=>!!item() && !!notice(item().kind),'收到待办并生成通知');
  };
  return {f,binding,posts,post,register,run,notice,settled,retry,item,answer};
}

const day = 24 * 3600_000;

it('FR-ORG-13 · 旧窗口在第七天后直接重发，未刷新记录也不向外投递',async t=>{
  const {f,posts,post,notice,settled,retry}=await fixture(t,()=>Response.json({ok:false}));
  post('help');
  await settled();
  const output=notice('reply')!;
  assert.equal(output.canRetry,true);
  assert.equal(posts.length,1);
  t.mock.method(f.app.orchestrator,'now',()=>output.at+7*day+1);
  // 不读 im.list，模拟七天都没刷新的旧页。
  const outcome=await retry(output.id).then(()=>'sent', (error: {code: string})=>error.code);
  await nextTask();
  assert.deepEqual({outcome,posts:posts.length},{outcome:'conflict',posts:1});
  assert.equal(notice('reply'),undefined);
});

it('FR-ORG-13 · 恰好七天时仍可核对并重发一次普通回执，成功后不能再重发',async t=>{
  const {f,posts,post,notice,settled,retry}=await fixture(t,()=>posts.length===1 ? Response.json({ok:false}) : ok());
  post('help');
  await settled();
  const output=notice('reply')!;
  assert.equal(output.canRetry,true);
  t.mock.method(f.app.orchestrator,'now',()=>output.at+7*day);
  await retry(output.id);
  await settled();
  assert.equal(notice('reply')?.state,'sent');
  await assert.rejects(retry(output.id),{code:'conflict'});
  assert.equal(posts.length,2);
});

it('FR-ORG-13 · 审批和查询在 24 小时后不再提供重发入口，保留失败事实并清除待发内容',async t=>{
  const {f,run,post,notice,settled}=await fixture(t,()=>Response.json({ok:false}));
  await run();
  await settled();
  post('status');
  await settled();
  const rows=[notice('approval')!,notice('status')!];
  assert.deepEqual(rows.map(row=>row.canRetry),[true,true]);
  const at=Math.max(...rows.map(row=>row.at));
  t.mock.method(f.app.orchestrator,'now',()=>at+day);
  for(const row of rows) {
    const later=notice(row.action)!;
    assert.equal(later.state,row.state);
    assert.equal(later.canRetry,false);
    const saved=f.app.ctx.bots.repo.db.prepare('SELECT token,content FROM im_outputs WHERE id=?').get(row.id)!;
    assert.equal(saved.token,null);
    assert.equal(saved.content,null);
  }
  assert.equal(notice('reply')?.canRetry,true);
});

it('FR-ORG-13 · 本机每个绑定只看最近四十条，七天后活动任务、已有对话和凭据不被当作收发记录删除',async t=>{
  const {f,run,post,settled,binding}=await fixture(t);
  await run();
  await settled();
  for(let i=0;i<21;i++) post('help');
  const {repo}=f.app.ctx.bots;
  await waitFor(()=>!repo.db.prepare("SELECT 1 FROM im_inputs WHERE state IN ('queued','working')").get() &&
    !repo.db.prepare("SELECT 1 FROM im_outputs WHERE state IN ('queued','working')").get(),'模拟派活和通知已落库');
  const before=repo.list('');
  assert.equal(before.recent.length,40);
  const thread=before.tasks![0]!.threadId;
  const oldest=Number(repo.db.prepare('SELECT min(at) AS first FROM im_inputs').get()!.first);
  let now=oldest+7*day;
  t.mock.method(f.app.orchestrator,'now',()=>now);
  assert.equal(repo.list('').recent.length,40);
  now=Math.max(...before.recent.map(r=>r.at))+7*day+1;
  const after=repo.list('');
  assert.deepEqual(after.recent,[]);
  assert.equal(after.bindings[0]?.credentialsReady,true);
  assert.equal(after.bindings[0]?.activeJobs,1);
  assert.equal(after.tasks?.[0]?.threadId,thread);
  assert.equal(after.tasks?.[0]?.state,'approval');
  await f.call('im.remove',{id:binding.id,expectedRevision:binding.revision});
  assert.deepEqual(repo.list('').tasks,[]);
  assert.equal(f.app.orchestrator.getThread(thread)?.id,thread);
});

function hold() {
  let release!:(r:Response)=>void;
  const pending=new Promise<Response>(resolve=>{release=resolve;});
  const wait=({signal}:Post)=>{
    signal.addEventListener('abort',()=>release(ok()),{once:true});
    return pending;
  };
  return {wait,release:()=>release(ok())};
}

for (const toggle of ['privacy','approval','all']) {
  it('关闭再恢复设置后旧审批不复活 · '+toggle,async t=>{
    const {f,posts,run,post,settled,item}=await fixture(t);
    await run();
    await settled();
    const token=posts.map(p=>p.body).join('').match(/approval:([\w-]+):approve/)?.[1];
    assert.ok(token);
    const change=(disabled:boolean)=>f.call('settings.update',{patch:{notifications:toggle==='privacy'
      ? {privacyMode:disabled} : toggle==='approval' ? {kinds:{approval:!disabled}} : {enabled:!disabled}}});
    await change(true);
    await change(false);
    post('approve '+token,25);
    await settled();
    assert.deepEqual(f.claude.sessions[0]!.received,['write:ask-permission']);
    assert.equal(item().kind,'approval');
  });
}

it('另一平台可继续投递，原绑定的消息仍保持先后顺序',async t=>{
  const gate=hold();
  let telegramAttempts=0;
  const {f,register,posts,post,settled}=await fixture(t,p=>
    p.host==='api.telegram.org' && ++telegramAttempts===1 ? gate.wait(p) : ok());
  const second=await register('slack');
  post('help');
  await waitFor(()=>posts.length===1,'Telegram 第一条暂停');
  try {
    post('help');
    const timestamp=String(Math.floor(Date.now()/1000));
    const body=Buffer.from(JSON.stringify({type:'event_callback',event_id:'ev-help',
      event:{type:'message',channel:'123',user:'17',text:'ruddan help'}}));
    const response=f.app.ctx.bots.receive(second.id,{body,headers:{
      'x-slack-request-timestamp':timestamp,'x-slack-signature':signSlack(slack.secret,timestamp,body),
    }});
    assert.equal(response.status,200);
    await waitFor(()=>f.app.ctx.bots.repo.list('').recent.some(a=>a.bindingId===second.id && a.direction==='out'),'Slack 已排队');
    await nextTask();
    assert.deepEqual(posts.map(p=>p.host),['api.telegram.org','slack.com']);
  } finally { gate.release(); }
  await settled();
  assert.deepEqual(posts.map(p=>p.host),['api.telegram.org','slack.com','api.telegram.org']);
});

for (const prompt of ['ask-permission','ask-question']) {
  it('隐私通用提醒排队期间已在 Ruddan 处理，不再发送 · '+prompt,async t=>{
    const gate=hold();
    let calls=0;
    const {posts,post,run,answer,settled,notice,item}=await fixture(t,p=>++calls===1?gate.wait(p):ok(),true);
    post('help');
    await waitFor(()=>calls===1,'先阻塞同一绑定');
    try {
      await run(prompt);
      const kind=item().kind;
      assert.equal(notice(kind)?.state,'queued');
      await answer();
    } finally { gate.release(); }
    await settled();
    assert.equal(notice(prompt==='ask-permission'?'approval':'question')?.state,'stale');
    assert.equal(posts.some(p=>p.body.includes(GENERIC_NOTICE.approval.zh) || p.body.includes(GENERIC_NOTICE.question.zh)),false);
  });
}

it('在途卡片遇到隐私开关，停止请求、清掉内容、禁止旧卡重新投递',async t=>{
  const gate=hold();
  const {f,posts,run,notice,settled,retry}=await fixture(t,p=>p.body.includes('reply_markup')?gate.wait(p):ok());
  await run();
  await waitFor(()=>posts.some(p=>p.body.includes('reply_markup')),'审批请求开始');
  const id=notice('approval')!.id;
  try {
    await f.call('settings.update',{patch:{notifications:{privacyMode:true}}});
    assert.ok(posts.find(p=>p.body.includes('reply_markup'))!.signal.aborted);
    await f.call('settings.update',{patch:{notifications:{privacyMode:false}}});
  } finally { gate.release(); }
  await settled();
  assert.equal(notice('approval')?.canRetry,false);
  await assert.rejects(retry(id),{code:'conflict'});
  const row=f.app.ctx.bots.repo.db.prepare('SELECT token,content FROM im_outputs WHERE id=?').get(id)!;
  assert.equal(row.token,null);
  assert.equal(row.content,null);
});

it('平台已经读到请求但回应丢失，记录结果未知，重启不自动重投',async t=>{
  const {f,posts,post,settled,notice,retry}=await fixture(t,()=>{ throw new Error('lost after accept'); });
  post('help');
  await settled();
  const result=notice('reply')!;
  assert.equal(result.state,'uncertain');
  assert.equal(result.canRetry,true);
  await f.restart();
  await settled();
  assert.equal(posts.length,1);
  await retry(result.id);
  await settled();
  assert.equal(posts.length,2);
  assert.equal(f.claude.sessions.length,0);
});

it('平台明确拒绝后的失败通知，在本机决定后立即失效，重试不会重新排队',async t=>{
  const {posts,run,settled,notice,retry,answer}=await fixture(t,()=>Response.json({ok:false,error_code:403}));
  await run();
  await settled();
  const failed=notice('approval')!;
  assert.equal(failed.state,'failed');
  assert.equal(failed.canRetry,true);
  const before=posts.length;
  await answer();
  await assert.rejects(retry(failed.id),{code:'conflict'});
  await settled();
  assert.equal(notice('approval')?.canRetry,false);
  assert.equal(posts.length,before);
});

it('FR-ORG-01/07/11 · 同一项目两个智能体发出同号请求，委派、机器人与人工审批各自结案',async t=>{
  const {f,run,post,posts,notice,settled}=await fixture(t);
  const parent=await f.create();
  const delegate=(threadId:string)=>f.call('delegation.create',{
    threadId,commandId:randomUUID(),driverId:'codex',prompt:'ask-permission',worktree:'root',
  });
  const {task}=await delegate(parent.id);
  const children=()=>f.app.orchestrator.delegation!.list(parent.id).tasks;
  await waitFor(()=>children()[0]?.state==='waiting','子智能体等候审批');
  await run();
  await settled();
  const thread=notice('approval')!.threadId!;
  const child=children()[0]!.childThreadId!;
  const [delegated]=f.app.orchestrator.store.listOpenInboxItems(child);
  const [external]=f.app.orchestrator.store.listOpenInboxItems(thread);
  assert.ok(delegated && external);
  assert.equal(delegated.requestId,external.requestId);
  assert.notEqual(delegated.id,external.id);
  assert.equal((await f.call('delegation.list',{threadId:thread})).createBlocked,'im');
  await assert.rejects(delegate(thread),{code:'permission_denied'});
  const button=posts.map(p=>p.body).join('').match(/approval:([\w-]+):approve/g);
  assert.equal(button?.length,1);
  post('approve '+delegated.id,25);
  await settled();
  assert.equal(f.app.orchestrator.store.listOpenInboxItems().length,2);
  await f.call('inbox.resolve',{itemId:delegated.id,response:{optionId:'deny'}});
  post('approve '+button![0]!.split(':')[1],25);
  await settled();
  assert.deepEqual(f.codex.sessions[0]!.received,['write:ask-permission','respond:req-1-1:deny']);
  assert.deepEqual(f.claude.sessions[0]!.received,['write:ask-permission','respond:req-1-1:allow']);
  f.codex.sessions[0]!.finishTurn();
  f.claude.sessions[0]!.finishTurn();
  await waitFor(()=>children()[0]?.state==='completed' && notice('ready')?.state==='sent','两个智能体各自结束');
  assert.equal(f.events(parent.id).filter(e=>e.type==='notice' && e.completedTask?.taskId===task.taskId).length,1);
  assert.equal(posts.filter(p=>p.body.includes('执行已结束')).length,1);
  assert.equal(f.app.orchestrator.store.listOpenInboxItems().length,0);
});

it('排队的详细卡片在隐私开启时改为通用提醒，马上关闭隐私也不回填原文',async t=>{
  const gate=hold();
  let calls=0;
  const {f,posts,post,run,notice,settled}=await fixture(t,p=>++calls===1?gate.wait(p):ok());
  post('help');
  await waitFor(()=>calls===1,'先阻塞同一绑定');
  try {
    await run();
    assert.equal(notice('approval')?.state,'queued');
    await f.call('settings.update',{patch:{notifications:{privacyMode:true}}});
    await f.call('settings.update',{patch:{notifications:{privacyMode:false}}});
  } finally { gate.release(); }
  await settled();
  assert.equal(posts.filter(p=>p.body.includes(GENERIC_NOTICE.approval.zh)).length,1);
  assert.doesNotMatch(posts.map(p=>p.body).join(''),/npm test|reply_markup|approval:/);
  assert.equal(f.app.orchestrator.store.listOpenInboxItems().length,1);
});

it('在途卡片遇到人工答复，停止旧投递且保留原决定',async t=>{
  const gate=hold();
  const {f,posts,answer,run,notice,settled}=await fixture(t,p=>p.body.includes('reply_markup')?gate.wait(p):ok());
  await run();
  await waitFor(()=>posts.some(p=>p.body.includes('reply_markup')),'开始调用平台');
  try {
    await answer();
    assert.ok(posts.find(p=>p.body.includes('reply_markup'))!.signal.aborted);
  } finally { gate.release(); }
  await settled();
  assert.equal(notice('approval')?.state,'stale');
  assert.equal(notice('approval')?.canRetry,false);
  assert.deepEqual(f.claude.sessions[0]!.received,['write:ask-permission','respond:req-1-1:deny']);
});

it('审批过期时人工重发立即冲突，不会沿用上一次的待办',async t=>{
  const {f,posts,run,notice,settled,retry}=await fixture(t,()=>Response.json({ok:false}));
  await run();
  await settled();
  const id=notice('approval')!.id;
  const count=posts.length;
  const now=f.app.orchestrator.now();
  t.mock.method(f.app.orchestrator,'now',()=>now+24*3600_000);
  await assert.rejects(retry(id),{code:'conflict'});
  assert.equal(notice('approval')?.canRetry,false);
  assert.equal(posts.length,count);
});

it('主机关机时在途通知留作待核实，重新启动只投递尚未开始的一条',async t=>{
  const gate=hold();
  let count=0;
  const {f,posts,post,settled}=await fixture(t,async p=>{
    if (++count!==1) return ok();
    await gate.wait(p);
    throw new Error('closed');
  });
  post('help');
  post('help');
  const rows=()=>f.app.ctx.bots.repo.list('').recent.filter(r=>r.direction==='out');
  await waitFor(()=>posts.length===1 && rows().length===2,'一条已开始，另一条排队');
  try { await f.restart(); } finally { gate.release(); }
  await settled();
  assert.equal(posts.length,2);
  assert.deepEqual(rows().map(r=>r.state).sort(),['sent','uncertain']);
  assert.equal(f.claude.sessions.length,0);
});

it('FR-ORG-07 · 在途查询遇到主机隐私开关，历史重试与已入队查询不重现任务号',async t=>{
  const gate=hold();
  let held=false;
  const {f,post,posts,settled,notice,retry}=await fixture(t,async p=>{
    if(!held && p.body.includes('最近任务')) {
      held=true;
      await gate.wait(p);
      throw new Error('delivery interrupted');
    }
    return ok();
  });
  post('run hang');
  await settled();
  const ref=posts.map(row=>row.body).join('').match(/R-[0-9A-F]{10}/)?.[0];
  assert.ok(ref);
  post('status');
  await waitFor(()=>held,'等待第一条状态出站');
  const first=notice('status')!;
  const message=posts.at(-1)!;
  const n=posts.length;
  post('status '+ref);
  const db=f.app.ctx.bots.repo.db;
  await waitFor(()=>!!db.prepare("SELECT id FROM im_outputs WHERE action='status' AND state='queued'").get(),'另一个请求已排队');
  try {
    await f.call('settings.update',{patch:{notifications:{privacyMode:true}}});
    assert.equal(message.signal.aborted,true);
    await f.call('settings.update',{patch:{notifications:{privacyMode:false}}});
  } finally { gate.release(); }
  await settled();
  await retry(first.id);
  await settled();
  assert.equal(posts.length,n+2);
  for(const row of posts.slice(n)) {
    assert.ok(row.body.includes('隐私'));
    assert.ok(!row.body.includes(ref) && !row.body.includes('进行中'));
  }
  assert.equal(f.claude.sessions.length,1);
});

it('FR-ORG-07 · 查询投递失败后只重查任务当前状态，不重发已经过期的等待结果',async t=>{
  let first=true;
  const {f,posts,run,post,answer,settled,notice,retry}=await fixture(t,p=>{
    if(first && p.body.includes('等待审批')) {
      first=false;
      return Response.json({ok:false,error_code:403});
    }
    return ok();
  });
  await run();
  await settled();
  post('status');
  await settled();
  const failed=notice('status')!;
  assert.ok(failed.canRetry);
  await answer();
  f.claude.sessions[0]!.finishTurn();
  await waitFor(()=>notice('ready')?.state==='sent','执行结束');
  await retry(failed.id);
  await settled();
  assert.match(posts.at(-1)!.body,/本轮已结束/);
  assert.equal(f.claude.sessions.length,1);
  assert.equal(f.claude.sessions[0]!.received.length,2);
});
