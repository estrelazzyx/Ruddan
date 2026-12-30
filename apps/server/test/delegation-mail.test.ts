import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';

async function start(t: TestContext, prompt='hang') {
  const host=await jobHost(t);
  const {id}=await host.create();
  const {task}=await host.call('delegation.create',{threadId:id,driverId:'codex',prompt,commandId:randomUUID()});
  const child=task.childThreadId!;
  const list=()=>host.app.orchestrator.delegation!.list(id);
  const send=(text:string,threadId=id,key:string=randomUUID())=>host.call('delegation.message',{
    threadId,taskId:task.taskId,text,commandId:key,
  }).then(result=>result.message);
  await waitFor(()=>['waiting','running','completed'].includes(list().tasks[0]!.state),'工作者可用');
  const worker=host.codex.sessions[0]!;
  const posts=()=>worker.received.filter(line=>line.startsWith('write:') && line.includes('[协作消息]'));
  return {host,id,child,worker,list,send,posts};
}

it('FR-ORG-11 · 协作信件在审批时只排队。一次取信，逐封回执，不会当作审批',async t=>{
  const {host,id,child,worker,list,send,posts}=await start(t,'ask-permission');
  const first=randomUUID();
  const letters=[await send('甲',id,first),await send('乙'),await send('丙')];
  assert.equal((await send('甲',id,first)).id,letters[0]!.id);
  assert.deepEqual(list().messages.map(m=>m.text),['甲','乙','丙']);
  assert.deepEqual(worker.received,['write:ask-permission']);
  const [pending]=host.app.orchestrator.store.listOpenInboxItems(child);
  assert.ok(pending);
  await host.call('inbox.resolve',{itemId:pending.id,response:{optionId:'deny'}});
  assert.equal(posts().length,0);
  worker.finishTurn();
  await waitFor(()=>list().messages.every(m=>m.delivery==='delivered'),'每一封都已送达');
  assert.equal(posts().length,1,'三封信只唤醒一次');
  assert.match(posts()[0]!,/甲[\s\S]*乙[\s\S]*丙/);
  for (const {id} of letters) {
    assert.equal(host.events(child).filter(e=>e.type==='message.delivery' && e.messageId===id && e.state==='sent').length,1);
  }
  await waitFor(()=>list().tasks[0]?.state==='completed','回填任务');
  await host.restart();
  assert.equal((await send('甲',id,first)).delivery,'delivered');
  assert.equal(host.codex.sessions.length,1);
  assert.equal(host.events(id).filter(e=>e.type==='notice'&&e.completedTask).length,1);
});

it('FR-ORG-11 · 不跨过普通消息取信，不吞掉普通追问',async t=>{
  const {host,child,worker,list,send,posts}=await start(t);
  await send('第一组一');
  await send('第一组二');
  await host.call('thread.send',{threadId:child,text:'独立追问',clientMessageId:randomUUID(),followUp:'queue'});
  await send('第二组一');
  await send('第二组二');
  worker.finishTurn();
  await waitFor(()=>list().messages.every(m=>m.delivery==='delivered'),'两组送达');
  assert.equal(posts().length,2);
  assert.deepEqual(worker.received.map(s=>s.split('\n')[0]),['write:hang','write:[协作消息] 第一组一','write:独立追问','write:[协作消息] 第二组一']);
  assert.ok(posts()[0]!.includes('第一组二') && posts()[1]!.includes('第二组二'));
});

it('FR-ORG-11 · 服务重启，未投递的信仅保留在邮箱，不能混入后来的正常对话',async t=>{
  const {host,id,child,send,list}=await start(t,'done');
  await host.call('thread.send',{threadId:id,text:'hang'});
  await waitFor(()=>host.claude.sessions[0]?.received[0]==='write:hang','父对话运行中');
  const key=randomUUID();
  const letter=await send('上一次的协作留言',child,key);
  assert.equal(letter.delivery,'pending');
  await host.restart();
  assert.equal(list().messages[0]!.delivery,'mailbox');
  assert.equal((await send(letter.text,child,key)).delivery,'mailbox');
  assert.equal(host.claude.sessions.length,1);
  await host.call('thread.send',{threadId:id,text:'现在只看新的工作'});
  await waitFor(()=>host.app.orchestrator.getThread(id)?.status==='idle','新一轮结束');
  assert.deepEqual(host.claude.sessions.flatMap(s=>s.received),['write:hang','write:现在只看新的工作']);
  assert.equal(host.app.orchestrator.modules.threads.queue.pending(id).length,0);
  assert.equal(host.events(id).filter(e=>e.type==='message.delivery'&&e.messageId===letter.id&&e.state==='failed').length,1);
});

it('FR-ORG-11 · 取消等待时每封信都只留在邮箱，不再唤醒',async t=>{
  const {host,child,worker,list,send,posts}=await start(t);
  const letters=[await send('已撤回甲'),await send('已撤回乙')];
  await host.call('thread.followUp.cancel',{threadId:child});
  worker.finishTurn();
  await waitFor(()=>list().tasks[0]?.state==='completed','收到本轮原始结果');
  assert.deepEqual(list().messages.map(m=>m.delivery),['mailbox','mailbox']);
  assert.equal(posts().length,0);
  for (const {id} of letters) assert.equal(host.events(child)
    .filter(e=>e.type==='message.delivery'&&e.messageId===id&&e.state==='failed').length,1);
});

it('FR-ORG-11 · 终端能力在等待时变化也不输入协作文本',async t=>{
  const {host,child,worker,list,send,posts}=await start(t);
  await send('排队的第一封');
  await send('排队的第二封');
  const core=host.app.orchestrator;
  const get=core.capabilities.bind(core);
  t.mock.method(core,'capabilities',(driver:string)=>{
    const caps=get(driver);
    return caps?{...caps,output:'terminal' as const}:caps;
  });
  worker.finishTurn();
  await waitFor(()=>list().messages.every(m=>m.delivery==='mailbox'),'只存邮箱');
  assert.equal((await send('直接投递',child)).delivery,'mailbox');
  assert.equal(posts().length,0);
  assert.equal(host.claude.sessions.length,0);
  assert.equal(core.modules.threads.queue.pending(child).length,0);
});

for(const state of ['sent','unconfirmed','failed'] as const) {
  it('FR-ORG-11 · 合并取信逐个记录异步回执 · '+state,async t=>{
    const {host,id,child,worker,list,send}=await start(t);
    let writes=0;
    Object.assign(worker,{writeWithReceipt:async (text:string)=>{
      writes++;
      assert.match(text,/甲[\s\S]*乙/);
      if(state==='unconfirmed') throw new Error('连接关闭');
      return {state,detail:state==='failed'?'无法交付':null};
    }});
    const letters=[await send('甲'),await send('乙')];
    worker.finishTurn();
    await waitFor(()=>list().messages.every(m=>m.delivery!=='pending'),'回执已保存');
    assert.equal(writes,1);
    for (const letter of letters) {
      assert.equal(host.events(child).filter(e=>e.type==='message.delivery'&&e.messageId===letter.id&&e.state===state).length,1);
      assert.equal(list().messages.find(m=>m.id===letter.id)?.delivery,state==='sent'?'delivered':'mailbox');
    }
    const summary=()=>host.events(id).filter(e=>e.type==='notice' && /协作消息已送达|未确认送达/.test(e.message));
    assert.equal(summary().length,1,'同一次取信只提示一次');
  });
}

for(const outcome of ['error','interrupted','exited'] as const) {
  it('FR-ORG-10/11 · 不把旧尝试的信件投递给新尝试 · '+outcome,async t=>{
    const {host,id,worker,list,send}=await start(t);
    const initial=list().tasks[0]!;
    const old=initial.attempts[0]!.id;
    const firstKey=randomUUID();
    const first=await send('原尝试的信件',id,firstKey);
    if(outcome==='exited') worker.exit(1);
    else worker.report({type:'turn.ended',reason:outcome});
    await waitFor(()=>list().tasks[0]?.state==='failed','任务已终止');
    assert.equal(list().messages[0]!.delivery,'mailbox');
    assert.deepEqual(worker.received,['write:hang']);
    const next=await host.call('delegation.control',{threadId:id,taskId:initial.taskId,attemptId:old,
      commandId:randomUUID(),action:'retry'});
    assert.equal(next.task.attempts.length,2);
    await waitFor(()=>list().tasks[0]?.state==='running','仅人工启动新尝试');
    const retired={threadId:id,taskId:initial.taskId,attemptId:old,text:'离线期间编辑',commandId:randomUUID()};
    await assert.rejects(host.call('delegation.message',retired),{code:'conflict'});
    assert.equal((await send(first.text,id,firstKey)).id,first.id,'原操作回查不投递');
    assert.equal(list().messages.length,1);
    await host.call('delegation.message',{...retired,attemptId:next.task.attempts[1]!.id,text:'当前信件'});
    host.codex.sessions.at(-1)!.finishTurn();
    await waitFor(()=>list().tasks[0]?.state==='completed','第二次尝试完成');
    assert.deepEqual(host.codex.sessions.flatMap(s=>s.received),['write:hang','write:hang','write:[协作消息] 当前信件']);
    assert.deepEqual(list().messages.map(m=>m.attemptId),next.task.attempts.map(a=>a.id));
  });
}

for(const failure of ['failed','throw','unconfirmed'] as const) {
  it('FR-ORG-10 · 复用会话派发被拒后可以人工重试，送达未知则不能重试 · '+failure,async t=>{
    const {host,id,worker,child,list}=await start(t);
    worker.report({type:'turn.ended',reason:'error'});
    await waitFor(()=>list().tasks[0]?.state==='failed','首次出错');
    const retry=()=>{
      const task=list().tasks[0]!;
      return host.call('delegation.control',{threadId:id,taskId:task.taskId,
        attemptId:task.attempts.at(-1)!.id,commandId:randomUUID(),action:'retry'});
    };
    Object.assign(worker,{writeWithReceipt:async()=>({state:failure,detail:'本次提交没有送达'})});
    if(failure==='throw') Object.assign(worker,{writeWithReceipt:()=>{throw new Error('提交前被拒绝');}});
    await retry();
    await waitFor(()=>list().tasks[0]?.state===(failure==='unconfirmed'?'unknown':'failed'),'收到派发结果');
    assert.deepEqual(worker.received,['write:hang']);
    Reflect.deleteProperty(worker,'writeWithReceipt');
    if(failure==='unconfirmed') {
      await assert.rejects(retry(),{code:'conflict'});
      assert.deepEqual(worker.received,['write:hang']);
      return;
    }
    assert.notEqual(host.app.orchestrator.store.getThread(child)?.status,'running','明确被拒不能卡在运行中');
    await retry();
    await waitFor(()=>list().tasks[0]?.state==='running','原会话接受下一次人工尝试');
    assert.deepEqual(worker.received,['write:hang','write:hang']);
    assert.equal(host.app.orchestrator.modules.threads.queue.pending(child).length,0);
    worker.finishTurn();
    await waitFor(()=>list().tasks[0]?.state==='completed','只有最后一次尝试完成');
    assert.equal(list().tasks[0]?.attempts.length,3);
  });
}
