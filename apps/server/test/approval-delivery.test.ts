import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { SessionRunner } from '../src/sessions.ts';
import { waitFor } from './helpers.ts';
import { minute, triggerHost } from './trigger-fixture.ts';
import { jobHost } from './job-host.ts';

async function robot(t: TestContext) {
  const replies:string[]=[];
  const cards:string[]=[];
  const f=await jobHost(t,{imFetch:async(_url,init)=>{
    const body=JSON.parse(String(init?.body));
    assert.equal(String(body.chat_id),'226');
    assert.equal(String(body.message_thread_id),'91');
    replies.push(body.text);
    if(body.reply_markup) cards.push(body.reply_markup.inline_keyboard[0][0].callback_data);
    return Response.json({ok:true});
  }});
  const credentials={secret:'local_header_approval',botToken:'19221:local_approval_only',botUsername:'Approval_test_bot'};
  const {binding}=await f.call('im.save',{commandId:randomUUID(),credentials,binding:{
    name:'模拟审批',platform:'telegram',environmentId:f.app.getStatus().environmentId,projectId:f.repo,
    driverId:'claude',chatIds:['226'],senderIds:['17'],approverIds:['25'],enabled:true,privacy:false,locale:'zh',
  }});
  let url=(await f.app.listen(0)).url;
  async function post(n:number,text:string,actor=17) {
    const res=await fetch(url+binding.callbackPath,{method:'POST',
      headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':credentials.secret},
      body:JSON.stringify({update_id:n,message:{message_id:n,message_thread_id:91,is_topic_message:true,
        from:{id:actor},chat:{id:226},text:'ruddan '+text}})});
    await res.body?.cancel();
    assert.equal(res.status,200);
  }
  const restart=async()=>{await f.restart();url=(await f.app.listen(0)).url;};
  const info=()=>f.app.ctx.bots.repo.list(url);
  const settle=()=>waitFor(()=>!info().recent.some(item=>['queued','working'].includes(item.state)),'出入站队列结算');
  await post(1,'run ask-permission');
  await waitFor(()=>cards.length===1,'收到授权请求');
  await settle();
  const id=info().tasks![0]!.threadId;
  const approve=(n=2)=>post(n,'approve '+cards[0]!.split(':')[1],25);
  const session=f.claude.sessions[0]!;
  return {f,info,id,session,approve,post,restart,settle,replies,cards};
}

it('FR-ORG-07 · 审批答复写入驱动时出错，不能提示提交成功或自动重做',async t=>{
  const {f,info,id,session,approve,post,restart,settle,replies}=await robot(t);
  const rejected=t.mock.method(session,'respond',()=>{throw new Error('通道关闭，不可外发内部细节');});
  await approve();
  await settle();
  await post(3,'status');
  await settle();
  const state=()=>info().recent.find(r=>r.action==='approval'&&r.direction==='in'&&r.threadId===id)?.state;
  assert.equal(f.app.orchestrator.store.db.raw.prepare(
    "SELECT status FROM outbox_effects WHERE thread_id=? AND json_extract(effect,'$.type')='respond'").get(id)?.status,'failed');
  assert.equal(rejected.mock.callCount(),1);
  assert.equal(state(),'uncertain');
  assert.equal(info().tasks?.[0]?.state,'unknown');
  assert.equal(replies.filter(text=>text.includes('任务状态待核实')).length,1);
  assert.match(replies.at(-1)!,/状态待核实/);
  assert.ok(replies.every(text=>!text.includes('已提交这次决定')&&!text.includes('内部细节')));
  await approve();await approve(4);await settle();
  assert.equal(rejected.mock.callCount(),1);
  await restart();await approve();await settle();
  assert.equal(f.claude.sessions.length,1);
  assert.equal(rejected.mock.callCount(),1);
});

it('FR-ORG-10/11 · 委派子任务人工答复未获驱动确认，不得继续显示正常运行或允许重试',async t=>{
  const f=await jobHost(t);
  const parent=(await f.create()).id;
  const {task}=await f.call('delegation.create',{threadId:parent,driverId:'claude',prompt:'ask-permission',commandId:randomUUID()});
  const read=()=>f.app.orchestrator.delegation!.list(parent).tasks[0]!;
  await waitFor(()=>read().state==='waiting','子任务等待审批');
  const child=read().childThreadId!;
  const item=f.app.orchestrator.store.listOpenInboxItems(child)[0]!;
  const rejected=t.mock.method(f.claude.sessions[0]!,'respond',()=>{throw new Error('模拟回执不明');});
  await f.call('inbox.resolve',{itemId:item.id,response:{optionId:'allow'}});
  assert.equal(rejected.mock.callCount(),1);
  assert.equal(read().state,'unknown');
  assert.ok(read().attempts[0]?.unproven);
  assert.equal(f.app.orchestrator.hasBackground(parent),true);
  await assert.rejects(f.call('delegation.control',{threadId:parent,commandId:randomUUID(),taskId:task.taskId,
    attemptId:task.attempts[0]!.id,action:'retry'}),{code:'conflict'});
  await f.restart();
  assert.equal(read().state,'unknown');
  assert.equal(rejected.mock.callCount(),1);
});

it('FR-ORG-09/11 · 审批答复未确认时工作流暂停，重启与迟到的完成事件都不能放行下一步',async t=>{
  const {f,save,set,list,clock}=await triggerHost(t);
  await set(await save({prompt:'ask-permission',steps:[{kind:'agent',driverId:'codex',prompt:'未确认时不能继续'}]}),true);
  clock.advance(minute);
  const current=()=>list().runs[0]!;
  await waitFor(()=>current()?.state==='waiting','工作流等待审批');
  const item=f.app.orchestrator.store.listOpenInboxItems(current().threadId!)[0]!;
  const session=f.claude.sessions[0]!;
  const rejected=t.mock.method(session,'respond',()=>{throw new Error('模拟回执不明');});
  await f.call('inbox.resolve',{itemId:item.id,response:{optionId:'deny'}});
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(current().state,'unconfirmed');
  session.finishTurn();
  await f.restart();
  assert.equal(rejected.mock.callCount(),1);
  assert.equal(current().state,'unconfirmed');
  assert.equal(current().flow?.trace[0]?.state,'unconfirmed');
  assert.equal(f.codex.sessions.length,0);
});

it('FR-ORG-07 · 一次性答复正常交付，重复批准和相反决定不能再次送达',async t=>{
  const {info,session,approve,post,restart,settle,replies,cards}=await robot(t);
  await approve();
  await settle();
  assert.equal(info().recent.find(r=>r.action==='approval'&&r.direction==='in')?.state,'replied');
  assert.equal(info().tasks?.[0]?.state,'running');
  assert.equal(replies.filter(text=>text.includes('已提交这次决定')).length,1);
  await approve();
  await post(3,'reject '+cards[0]!.split(':')[1],25);
  await settle();
  session.finishTurn();
  await waitFor(()=>info().tasks?.[0]?.state==='ready','工作已结束');
  await settle();
  await restart();await approve();await settle();
  assert.deepEqual(session.received,['write:ask-permission','respond:req-1-1:allow']);
  assert.equal(replies.filter(text=>text.includes('本轮执行已结束')).length,1);
});

it('FR-ORG-07 · 驱动先接到决定后报错，迟到的完成结果仍只回填一次',async t=>{
  const {info,session,approve,post,restart,settle,replies}=await robot(t);
  const submit=session.respond.bind(session);
  t.mock.method(session,'respond',(...args:Parameters<typeof submit>)=>{
    submit(...args);
    throw new Error('模拟回应丢失');
  });
  await approve();await settle();
  assert.equal(info().tasks?.[0]?.state,'unknown');
  await approve(3);await settle();
  session.finishTurn();
  await waitFor(()=>info().tasks?.[0]?.state==='ready','收到确切结果');
  await settle();await restart();await post(4,'status');await settle();
  assert.deepEqual(session.received,['write:ask-permission','respond:req-1-1:allow']);
  assert.equal(replies.filter(text=>text.includes('本轮执行已结束')).length,1);
  assert.equal(replies.filter(text=>text.includes('已提交这次决定')).length,0);
  assert.match(replies.at(-1)!,/本轮已结束/);
});

for (const phase of ['pending','failed','done'] as const) {
  it('FR-ORG-07 · 主机写入审批后未及记录聊天回执，重启只核实对应答复 · '+phase,async t=>{
    const {f,id,info,session,approve,settle,restart,replies}=await robot(t);
    const db=f.app.orchestrator.store.db.raw;
    // 让最后的入站结算事务失败，保留与进程在该处退出相同的持久状态。
    db.exec(`CREATE TEMP TRIGGER hold_result BEFORE UPDATE OF state ON im_inputs
      WHEN OLD.state='working' AND OLD.action='approval' AND NEW.state<>'working'
      BEGIN SELECT RAISE(ABORT,'模拟关机'); END`);
    const report=t.mock.method(console,'error',()=>{});
    const pause=phase==='pending' ? t.mock.method(SessionRunner.prototype,'pump',()=>{}) : null;
    if (phase==='failed') t.mock.method(session,'respond',()=>{throw new Error('模拟通道已关闭');});
    try {
      await approve();
      await waitFor(()=>report.mock.callCount()>0,'最后一步未提交');
      assert.deepEqual(report.mock.calls.map(c=>c.arguments),[['[ruddan] 无法完成机器人事件，请在本机检查记录。']]);
    } finally {
      report.mock.restore();
      pause?.mock.restore();
    }
    const row=db.prepare("SELECT id,content FROM im_inputs WHERE thread=? AND action='approval' AND state='working'").get(id)!;
    assert.ok(row);
    assert.ok(!String(row.content).includes('inboxItemId'));
    const state=()=>info().recent.find(r=>r.id===row.id)?.state;
    const effect=()=>f.app.orchestrator.store.db.raw.prepare(
      "SELECT status FROM outbox_effects WHERE thread_id=? AND json_extract(effect,'$.type')='respond'").get(id)?.status;
    assert.equal(effect(),phase);
    for(let n=0;n<2;n++){
      await restart();await approve();await settle();
      assert.equal(state(),phase==='done'?'replied':'uncertain');
      assert.equal(effect(),phase==='pending'?'voided':phase);
      assert.equal(f.claude.sessions.length,1);
      assert.equal(session.received.filter(s=>s.startsWith('respond:')).length,phase==='done'?1:0);
    }
    assert.equal(replies.filter(s=>s.includes('已提交这次决定')).length,0);
  });
}

it('FR-ORG-07 · 旧版通用回执无法证明本次审批送达，不能根据另一条决定或命令已受理推断成功',async t=>{
  const {f,info,session,approve,restart,settle,replies}=await robot(t);
  await approve();await settle();
  const id=info().recent.find(r=>r.action==='approval'&&r.direction==='in')!.id;
  const db=f.app.orchestrator.store.db.raw;
  // 旧版的 ack 也可能是拒收或过期通知。缺少投递凭据时，保留原决定供人工核对。
  assert.equal(db.prepare("UPDATE im_outputs SET dedupe=? WHERE dedupe=?").run('ack:'+id,'submitted:'+id).changes,1);
  db.prepare("UPDATE im_inputs SET state='working',thread=NULL,content=NULL WHERE id=?").run(id);
  await restart();await approve();await settle();
  assert.equal(info().recent.find(r=>r.id===id)?.state,'uncertain');
  assert.deepEqual(session.received,['write:ask-permission','respond:req-1-1:allow']);
  assert.equal(replies.filter(text=>text.includes('已提交这次决定')).length,1);
});
