import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { FakeSession } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';

async function setup(t:TestContext) {
  const sent:string[]=[];
  const cards:string[]=[];
  let reject=false;
  const f=await jobHost(t,{imFetch:async(_url,init)=>{
    if (reject) throw new Error('模拟平台暂时离线');
    const msg=JSON.parse(String(init!.body));
    assert.equal(String(msg.chat_id),'226');
    assert.equal(String(msg.message_thread_id),'91');
    sent.push(msg.text);
    if (msg.reply_markup) cards.push(msg.reply_markup.inline_keyboard[0][0].callback_data);
    return Response.json({ok:true});
  }});
  const credentials={secret:'test_header_for_recovery',botToken:'19221:mock_for_recovery',botUsername:'Recovery_test_bot'};
  const rule={environmentId:f.app.getStatus().environmentId,name:'测试重启',platform:'telegram' as const,driverId:'claude',
    projectId:f.repo,chatIds:['226'],senderIds:['17'],approverIds:['25'],enabled:true,locale:'zh' as const,privacy:false};
  const {binding}=await f.call('im.save',{binding:rule,credentials,commandId:randomUUID()});
  const edit={id:binding.id,expectedRevision:binding.revision};
  let url=(await f.app.listen(0)).url;
  async function post(n:number,cmd:string,user=17) {
    const res=await fetch(url+binding.callbackPath,{method:'POST',
      headers:{'content-type':'application/json','x-telegram-bot-api-secret-token':credentials.secret},
      body:JSON.stringify({update_id:n,message:{message_id:n,message_thread_id:91,is_topic_message:true,
        from:{id:user},chat:{id:226},text:'ruddan '+cmd}})});
    assert.equal(res.status,200);
    await res.body?.cancel();
  }
  const restart=async()=>{await f.restart();url=(await f.app.listen(0)).url;};
  const list=()=>f.app.ctx.bots.repo.list(url);
  const settled=()=>waitFor(()=>!list().recent.some(item=>['queued','working'].includes(item.state)),'收发队列结算');
  const writes=()=>f.claude.sessions.flatMap(s=>s.received);
  return {f,post,restart,list,settled,writes,sent,cards,edit,rule,offline:(value:boolean)=>{reject=value;}};
}

it('FR-ORG-07/08 · 重启打断启动前的程序解析，原请求和后续排队项顺序不变，各只派发一次',async t=>{
  const {f,post,restart,list,settled,writes,sent}=await setup(t);
  const gate=f.pauseNextLaunch();
  try {
    await post(1,'run 第一条');
    await waitFor(gate.entered,'启动前解析');
    await post(2,'run 第二条');
    assert.deepEqual(writes(),[]);
    assert.equal(f.app.orchestrator.listThreads().length,0);
    const next=restart();
    gate.release();
    await next;
  } finally { gate.release(); }
  await post(1,'run 第一条');
  await post(2,'run 第二条');
  await settled();
  assert.deepEqual(writes(),['write:第一条','write:第二条']);
  await waitFor(()=>list().tasks?.filter(task=>task.state==='ready').length===2,'两次结算');
  await settled();
  await restart();
  await settled();
  assert.equal(sent.filter(s=>s.includes('本轮执行已结束')).length,2);
  assert.deepEqual(writes(),['write:第一条','write:第二条']);
});

it('FR-ORG-07/10 · 智能体首条输入回执不明，查询不能声称正在执行，重启和回调重投不重复尝试',async t=>{
  let attempts=0;
  Object.defineProperty(FakeSession.prototype,'writeWithReceipt',{configurable:true,value:async()=>{
    attempts++;
    return {state:'unconfirmed',detail:'模拟响应丢失'};
  }});
  t.after(()=>{Reflect.deleteProperty(FakeSession.prototype,'writeWithReceipt');});
  const {f,list,sent,post,settled,restart}=await setup(t);
  await post(11,'run 请核对');
  await waitFor(()=>attempts===1,'接收第一条请求');
  await settled();
  const id=list().tasks![0]!.threadId;
  assert.ok(f.events(id).some(e=>e.type==='message.delivery' && e.state==='unconfirmed'));
  await post(12,'status');
  await settled();
  assert.equal(list().tasks![0]?.state,'unknown');
  assert.match(sent.at(-1)!,/待核实/);
  assert.equal(list().bindings[0]!.activeJobs,1);
  assert.equal(list().recent.find(row=>row.action==='run')?.state,'uncertain');
  assert.ok(!sent.some(s=>s.includes('已交给智能体')));
  await restart();
  await post(11,'run 请核对');
  await settled();
  assert.equal(attempts,1);
  assert.equal(list().tasks![0]?.state,'unknown');
  assert.equal(sent.filter(s=>s.includes('任务状态待核实')).length,1);
});

it('FR-ORG-07 · 派活回执发送失败后任务已完成，只能重发终态，不能重发过时的启动提示',async t=>{
  const {f,post,settled,list,writes,offline,restart,edit,sent}=await setup(t);
  offline(true);
  await post(21,'run hang');
  await waitFor(()=>writes().length===1,'收到任务');
  await settled();
  const ack=list().recent.find(e=>e.action==='reply' && e.canRetry)!;
  assert.ok(ack);
  f.claude.sessions[0]!.finishTurn();
  await waitFor(()=>list().tasks![0]?.state==='ready','首轮已完成');
  await settled();
  const done=list().recent.find(e=>e.action==='ready' && e.canRetry)!;
  assert.ok(done);
  offline(false);
  await restart();
  await f.call('im.retry',{...edit,deliveryId:done.id});
  await settled();
  await assert.rejects(f.call('im.retry',{...edit,deliveryId:ack.id}),{code:'conflict'});
  assert.equal(list().recent.find(e=>e.id===ack.id)?.canRetry,false);
  assert.deepEqual(writes(),['write:hang']);
  assert.equal(sent.length,1);
  assert.match(sent[0]!,/本轮执行已结束/);
});

it('FR-ORG-07 · 初次收件未知时仍接收迟到的完成证据，不向同一话题补发旧的未知提醒',async t=>{
  let attempts=0;
  Object.defineProperty(FakeSession.prototype,'writeWithReceipt',{configurable:true,value:async()=>{
    attempts++;
    throw new Error('模拟连接中断');
  }});
  t.after(()=>{Reflect.deleteProperty(FakeSession.prototype,'writeWithReceipt');});
  const {f,list,post,settled,restart,sent,offline,edit}=await setup(t);
  offline(true);
  await post(31,'run 请核对');
  await waitFor(()=>list().tasks?.[0]?.state==='unknown','首条回执待核实');
  await settled();
  const pending=list().recent.find(r=>r.action==='failed' && r.canRetry)!;
  assert.ok(pending);
  offline(false);
  f.claude.sessions[0]!.finishTurn();
  await waitFor(()=>list().tasks?.[0]?.state==='ready','迟到的结果');
  await settled();
  await restart();
  await post(31,'run 请核对');
  await assert.rejects(f.call('im.retry',{...edit,deliveryId:pending.id}),{code:'conflict'});
  assert.equal(list().bindings[0]!.activeJobs,0);
  assert.equal(list().recent.find(r=>r.action==='run')?.state,'started');
  assert.equal(attempts,1);
  assert.equal(sent.length,1);
  assert.match(sent[0]!,/本轮执行已结束/);
});

for (const reboot of [false,true]) it('FR-ORG-07/13 · 程序解析中开关隐私，不补发任务号、命令或按钮 · '+(reboot?'重启':'直接继续'),async t=>{
  const {f,post,settled,sent,cards,list,restart}=await setup(t);
  const gate=f.pauseNextLaunch();
  try {
    await post(41,'run ask-permission');
    await waitFor(gate.entered,'准备中');
    for (const privacyMode of [true,false]) await f.call('settings.update',{patch:{notifications:{privacyMode}}});
    if (reboot) {
      const next=restart();
      gate.release();
      await next;
    }
  } finally { gate.release(); }
  await waitFor(()=>list().tasks?.[0]?.state==='approval','仍在主机审核');
  await settled();
  assert.equal(list().tasks![0]!.taskRef,null);
  assert.deepEqual(cards,[]);
  assert.doesNotMatch(sent.join(' '),/R-[0-9A-F]{10}|npm test|ask-permission/);
  assert.equal(f.app.orchestrator.store.listOpenInboxItems().length,1);
});

it('FR-ORG-07/11 · 审批时断线和重启，原卡重发、旧按钮与原派活均不得重新执行',async t=>{
  const {f,post,settled,restart,list,cards,writes}=await setup(t);
  await post(51,'run ask-permission');
  await waitFor(()=>cards.length===1,'原审批卡');
  await settled();
  const token=cards[0]!.split(':')[1]!;
  const threadId=list().tasks![0]!.threadId;
  await assert.rejects(f.call('delegation.create',{threadId,driverId:'codex',commandId:randomUUID(),prompt:'不应执行'}),
    {code:'permission_denied'});
  await restart();
  await post(51,'run ask-permission');
  await post(52,'approve '+token,25);
  await post(52,'approve '+token,25);
  await settled();
  assert.equal(list().recent.filter(r=>r.action==='approval' && r.direction==='in' && r.state==='stale').length,1);
  assert.equal(f.app.orchestrator.store.listOpenInboxItems().length,0);
  assert.deepEqual(writes(),['write:ask-permission']);
  assert.equal(f.codex.sessions.length,0);
  assert.equal(cards.length,1);
});

it('FR-ORG-07 · 旧版本遗留的可重试启动提示不盖过完成结论，重复事件不会新增任务',async t=>{
  const {f,restart,post,offline,settled,edit,list,writes}=await setup(t);
  offline(true);
  await post(61,'run hang');
  await waitFor(()=>list().recent.some(r=>r.action==='reply' && r.canRetry),'首次响应未送达');
  const receipt=list().recent.find(r=>r.action==='reply')!;
  f.claude.sessions[0]!.finishTurn();
  await waitFor(()=>list().tasks?.[0]?.state==='ready','正常完成');
  await settled();
  // 旧主机只清除补存提醒，失败的启动提示仍会显示“重发”。
  f.app.ctx.bots.repo.db.prepare("UPDATE im_outputs SET content=?,state='failed' WHERE id=?").run('旧的启动提示',receipt.id);
  await restart();
  await post(61,'run hang');
  assert.equal(list().recent.find(r=>r.id===receipt.id)?.canRetry,false);
  await assert.rejects(f.call('im.retry',{...edit,deliveryId:receipt.id}),{code:'conflict'});
  assert.ok(list().recent.some(r=>r.action==='ready' && r.canRetry));
  assert.deepEqual(writes(),['write:hang']);
});

it('FR-ORG-07/08 · 恢复刚把派活放回队列又停机，过期项不启动，较新项仍只执行一次',async t=>{
  const {f,post,restart,settled,writes,list}=await setup(t);
  const gate=f.pauseNextLaunch();
  try {
    await post(81,'run 旧任务');
    await waitFor(gate.entered,'尚未建对话');
    await post(82,'run 新任务');
    const first=f.restart();
    gate.release();
    await first;
    // 启动核对已提交，首轮 setImmediate 尚未从队列取件时再次关闭。
    const db=f.app.ctx.bots.repo.db;
    const changed=db.prepare(`UPDATE im_inputs SET at=at-86400000 WHERE state='queued'
      AND thread IS NULL AND json_extract(content,'$.beforeCreate')=1`).run();
    assert.equal(changed.changes,1);
    await restart();
  } finally {gate.release();}
  await post(81,'run 旧任务');
  await post(82,'run 新任务');
  await settled();
  assert.deepEqual(writes(),['write:新任务']);
  assert.equal(list().recent.filter(r=>r.action==='run' && r.state==='stale').length,1);
  assert.equal(f.app.ctx.bots.repo.db.prepare('SELECT 1 FROM im_inputs WHERE content IS NOT NULL').get(),undefined);
  await restart();
  await settled();
  assert.deepEqual(writes(),['write:新任务']);
  assert.equal(f.app.orchestrator.listThreads().length,1);
});

for (const action of ['continue','archive','expire','disable'] as const) {
  it('FR-ORG-07/08 · 已建对话但首条指令未提交时关机，恢复前复核原始条件 · '+action,async t=>{
    const {f,post,restart,list,settled,writes,edit,rule}=await setup(t);
    const core=f.app.orchestrator;
    const execute=core.execute.bind(core);
    let child='';
    let release!:()=>void;
    const gate=new Promise<void>(done=>{release=done;});
    t.mock.method(core,'execute',async (...args:Parameters<typeof core.execute>)=>{
      const result=await execute(...args);
      if (result.ok && result.threadId && result.commandId.startsWith('rd-im-create-')) {
        child=result.threadId;
        await gate;
      }
      return result;
    });
    try {
      await post(71,'run 原任务');
      await waitFor(()=>!!child,'对话已提交，未写入提供方');
      assert.deepEqual(writes(),[]);
      if (action==='archive') await f.call('thread.archive',{threadId:child});
      if (action==='expire') f.app.ctx.bots.repo.db.prepare('UPDATE im_inputs SET at=at-86400000 WHERE thread=?').run(child);
      if (action==='disable') await f.call('im.save',{commandId:randomUUID(),binding:{...rule,enabled:false},edit});
      const next=restart();
      release();
      await next;
    } finally {release();}
    if (action!=='disable') await post(71,'run 原任务');
    await settled();
    if (action==='continue') await waitFor(()=>list().tasks?.[0]?.state==='ready','原对话完成');
    await restart();
    await settled();
    assert.deepEqual(writes(),action==='continue'?['write:原任务']:[]);
    assert.deepEqual(f.app.orchestrator.listThreads(true).map(r=>r.id),[child]);
    assert.equal(list().bindings[0]?.activeJobs,0);
    assert.equal(f.app.ctx.bots.repo.db.prepare('SELECT 1 FROM im_inputs WHERE content IS NOT NULL').get(),undefined);
  });
}
