// FR-GIT-05 / FR-ORG-03、10、11。监视的写入、人工审批与重启相互独立。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import type { PullRequest } from '@marina/contracts';
import type { DeliveryReceipt } from '@marina/provider-core';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';

async function scenario(t: TestContext, own = false, oneSlot = false) {
  const channel: {text:string;reply_markup?:{inline_keyboard:{callback_data:string}[][]}}[]=[];
  const url = 'https://github.com/example/fake/pull/43';
  const remote: PullRequest = {
    url, id: '43', title: '合并请求', state: 'open', checks: 'pending', hasConflicts: false,
    snapshot: { id: 'initial', head: 'a'.repeat(40), at: 1, checks: [], comments: [], incomplete: [],
      reviewIds: [], requiredPassed: false, inMergeQueue: false },
  };
  const host = await jobHost(t, {
    imFetch:async (_,init)=>{
      channel.push(JSON.parse(String(init?.body)));
      return Response.json({ok:true});
    },
    readWatchedPr: async () => {
      remote.snapshot!.id = randomUUID();
      return structuredClone(remote);
    },
  }, ['claude']);
  const instance = oneSlot ? (await host.call('provider.saveInstance',{config:{
    label:'机器人与主对话共用',driverId:'claude',program:process.execPath,dataDir:null,args:[],env:{},maxConcurrentTurns:1,
  }})).instance : undefined;
  const {id: parent} = instance ? (await host.call('thread.create',{
    providerInstanceId:instance.id,projectRoot:host.repo,worktree:'root',title:'主对话',
  })).thread : await host.create();
  const { task } = await host.call('delegation.create', { threadId: parent, driverId: 'codex',
    commandId: randomUUID(), worktree: 'root', prompt: own ? 'ask-permission' : '核对变更' });
  const state = () => host.app.orchestrator.delegation!.list(parent).tasks[0]!.state;
  await waitFor(() => state() === (own ? 'waiting' : 'completed'), '子对话已到达预定状态');
  const child = task.childThreadId!;
  const threadId = own ? parent : child;
  host.app.orchestrator.store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(threadId,JSON.stringify(remote));
  const params = { threadId, url };
  const status = () => host.call('git.prWatch', { ...params, action:'status' });
  const start = async () => host.call('git.prWatch', { ...params, action:'start', maxWakes:2, maxFailures:3,
    snapshotId:(await status()).snapshotId!, ...(own ? {} : {wakeThreadId:parent}) });
  const stop = () => host.call('git.prWatch', { ...params, action:'stop' });
  const tick = () => host.app.ctx.prWatch.tick();
  const wakes = () => host.events(parent).filter(p => p.type==='user.message' && p.messageId.startsWith('pr-watch-'));
  const answer = async (id:string) => {
    const [pending] = host.app.orchestrator.store.listOpenInboxItems(id);
    assert.ok(pending);
    await host.call('inbox.resolve', {itemId:pending.id, response:{optionId:'deny'}});
    const worker=(id===parent?host.claude:host.codex).sessions[0]!;
    await waitFor(()=>worker.received.some(text=>text.endsWith(':deny')),'人工拒绝已送达');
    worker.finishTurn();
    await waitFor(()=>host.app.orchestrator.getThread(id)?.status==='idle','人工审批回合已完成');
  };
  await start();
  return { host, remote, parent, child, instance, channel, status, start, stop, tick, wakes, answer };
}

it('FR-GIT-05 · 主对话自身的 PR 变化等子任务审批结束后再通知，不启动并行回合',async t=>{
  const f=await scenario(t,true);
  f.remote.hasConflicts=true;
  await f.tick();
  assert.equal(f.host.app.orchestrator.store.listOpenInboxItems(f.child).length,1);
  assert.equal(f.wakes().length,0);
  assert.equal((await f.status()).pending,true);
  await f.answer(f.child);
  await waitFor(()=>!f.host.app.orchestrator.hasBackground(f.parent),'已完成子任务');
  await f.tick();
  await f.tick();
  assert.equal(f.wakes().length,1);
});

it('FR-GIT-05 · 人工审批期间已解除冲突、退出队列和修复的检查不再误报，保留新评审',async t=>{
  const f=await scenario(t);
  await f.host.call('thread.send',{threadId:f.parent,clientMessageId:randomUUID(),text:'ask-permission'});
  await waitFor(()=>f.host.app.orchestrator.store.listOpenInboxItems(f.parent).length===1,'父对话审批');
  const snapshot=f.remote.snapshot!;
  f.remote.hasConflicts=true;
  snapshot.inMergeQueue=true;
  snapshot.checks=[{name:'build',summary:'failed',status:'failed'}];
  snapshot.reviewIds=['1'];
  await f.tick();
  assert.equal(f.wakes().length,0);
  assert.equal((await f.status()).deferred,'approval');
  f.remote.hasConflicts=false;
  snapshot.inMergeQueue=false;
  snapshot.requiredPassed=true;
  snapshot.checks[0]!.status='passed';
  await f.tick();
  await f.answer(f.parent);
  await f.tick();
  await f.tick();
  const [msg]=f.wakes();
  assert.ok(msg?.type==='user.message');
  assert.match(msg.text,/新评审/);
  assert.match(msg.text,/必需检查全部通过/);
  assert.doesNotMatch(msg.text,/检查失败|合并冲突|进入合并队列/);
  assert.equal(f.wakes().length,1);
});

it('FR-GIT-05 · 自动提醒启动失败不记作成功唤醒，监视暂停至本机确认',async t=>{
  const f=await scenario(t);
  f.host.claude.failNextSpawn=true;
  f.remote.hasConflicts=true;
  await f.tick();
  await waitFor(()=>f.host.events(f.parent).some(p=>p.type==='message.delivery' && p.state==='failed'),'提供方写入失败');
  const result=await f.status();
  assert.deepEqual([result.state,result.reason,result.wakes],['paused','send',0]);
  await f.host.restart();
  await f.tick();
  assert.equal(f.wakes().length,1);
  assert.equal((await f.status()).reason,'send');
  assert.equal(f.host.claude.sessions.length,0);
});

async function slowReceipt(t: TestContext) {
  const f=await scenario(t);
  await f.host.call('thread.send',{threadId:f.parent,clientMessageId:randomUUID(),text:'first'});
  await waitFor(()=>!!f.host.claude.sessions[0] && f.host.app.orchestrator.getThread(f.parent)?.status==='idle','建立会话');
  let finish!: (receipt: DeliveryReceipt)=>void;
  const receipt=new Promise<DeliveryReceipt>(resolve=>{finish=resolve;});
  const seen:string[]=[];
  Object.assign(f.host.claude.sessions[0]!, {writeWithReceipt:(text:string)=>{seen.push(text);return receipt;}});
  f.remote.hasConflicts=true;
  await f.tick();
  await waitFor(()=>seen.length===1,'发出监视提醒');
  return {...f,finish,seen};
}

it('FR-GIT-05 · 未拿到回执就重启时暂停并提示核实，不重复发送', async t=>{
  const f=await slowReceipt(t);
  await f.host.restart();
  f.finish({state:'sent',detail:null});
  await f.tick();
  const result=await f.status();
  assert.deepEqual([result.state,result.reason,result.wakes],['paused','unconfirmed',0]);
  assert.equal(f.wakes().length,1);
});

it('FR-GIT-05 · 人工重设监视后旧回执不能改变新一轮计数或状态', async t=>{
  const f=await slowReceipt(t);
  await f.stop();
  await f.start();
  f.finish({state:'failed',detail:'旧通知明确失败'});
  await waitFor(()=>f.host.events(f.parent).some(p=>p.type==='message.delivery' && p.state==='failed'),'旧回执返回');
  const result=await f.status();
  assert.deepEqual([result.state,result.reason,result.wakes],['watching',null,0]);
});

it('FR-GIT-05 · 尚未确认的计划不会被 PR 通知消费，也不误报发送失败',async t=>{
  const f=await scenario(t);
  const {host,parent}=f;
  const planId=randomUUID();
  const done=()=>waitFor(()=>host.app.orchestrator.getThread(parent)?.status==='idle','本轮完成');
  await host.call('thread.send',{threadId:parent,workMode:'plan',clientMessageId:planId,text:'先写计划'});
  await done();
  f.remote.hasConflicts=true;
  await f.tick();
  const result=await f.status();
  assert.deepEqual([result.state,result.pending,result.wakes,result.deferred],['watching',true,0,'plan']);
  assert.equal((await host.call('thread.get',{threadId:parent})).work?.plan?.id,planId);
  await host.call('thread.send',{threadId:parent,approvedPlan:planId,clientMessageId:randomUUID(),text:'执行已核准计划'});
  await done();
  await f.tick();
  assert.equal(f.wakes().length,1);
});

it('FR-GIT-05 / FR-ORG-07、08 · 同一账号被机器人占用时停止监视，审批结束后不补发旧提醒',async t=>{
  const f=await scenario(t,false,true);
  const {host,channel,parent,instance}=f;
  assert.ok(instance);
  const {url}=await host.app.listen(0);
  const secret='synthetic_shared_slot';
  const {binding}=await host.call('im.save',{commandId:randomUUID(),binding:{
    name:'本机测试',platform:'telegram',environmentId:host.app.getStatus().environmentId,projectId:host.repo,driverId:'claude',
    providerInstanceId:instance.id,chatIds:['123'],senderIds:['17'],approverIds:['25'],enabled:true,privacy:false,locale:'zh',
  },credentials:{secret,botToken:'8675309:mock_slot_123456',botUsername:'slot_test_bot'}});
  const post=async (input:unknown)=>{
    const res=await fetch(url+binding.callbackPath,{method:'POST',headers:{
      'Content-Type':'application/json','X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify(input)});
    assert.ok(res.ok);
    await res.text();
  };
  await post({update_id:1,message:{from:{id:17},chat:{id:123},text:'ruddan run ask-permission'}});
  await waitFor(()=>channel.some(m=>!!m.reply_markup),'机器人审批卡');
  const job=host.claude.sessions[0]!;
  const command=channel.find(m=>m.reply_markup)!.reply_markup!.inline_keyboard[0]![0]!.callback_data;
  f.remote.hasConflicts=true;
  await f.tick();
  const before=await f.status();
  await f.stop();
  assert.deepEqual(job.received,['write:ask-permission']);
  await post({update_id:2,callback_query:{id:'ack-2',data:command,from:{id:25},
    message:{from:{id:8675309},chat:{id:123}}}});
  await waitFor(()=>job.received.length===2,'原会话审批已送达');
  job.finishTurn();
  await waitFor(()=>channel.some(m=>m.text.includes('执行已结束')),'机器人第一轮回执');
  const probe=(await host.call('thread.create',{providerInstanceId:instance.id,cwd:host.repo})).thread;
  await host.call('thread.send',{threadId:probe.id,text:'确认名额已释放'});
  await waitFor(()=>host.claude.sessions.some(s=>s.received.includes('write:确认名额已释放')),'名额归还');
  assert.equal(host.claude.sessions.filter(s=>s.input.threadId===parent).length,0);
  assert.equal(f.wakes().length,0);
  assert.equal(before.pending,true);
  assert.equal(before.deferred,'capacity');
  assert.equal((await f.status()).state,'off');
  assert.equal(channel.filter(m=>m.text.includes('执行已结束')).length,1);
  assert.equal(channel.some(m=>m.text.includes('PR 自动监视')),false);
});

for (const state of ['failed','unconfirmed','sent'] as const) {
  it('FR-GIT-05 · 按实际回执结算，等回执期间的新事件不重复发 · '+state,async t=>{
    const f=await slowReceipt(t);
    const waiting=await f.status();
    assert.equal(waiting.awaitingDelivery,true);
    assert.equal(waiting.wakes,0);
    f.remote.snapshot!.reviewIds=['new'];
    await f.tick();
    assert.equal(f.seen.length,1);
    assert.equal((await f.status()).pending,true);
    f.finish(state==='sent'?{state,detail:null}:{state,detail:'模拟未确认或拒绝'});
    await waitFor(()=>f.host.events(f.parent).some(p=>p.type==='message.delivery' &&
      p.messageId.startsWith('pr-watch-') && p.state===state),'模拟提供方回执落盘');
    const result=await f.status();
    assert.equal(result.awaitingDelivery,undefined);
    assert.equal(result.wakes,state==='sent'?1:0);
    assert.equal(result.reason,state==='sent'?null:state==='failed'?'send':'unconfirmed');
    const session=f.host.claude.sessions[0]!;
    Reflect.deleteProperty(session,'writeWithReceipt');
    if (state==='sent') {
      session.finishTurn();
      await waitFor(()=>f.host.app.orchestrator.getThread(f.parent)?.status==='idle','上一轮结束');
    }
    await f.tick();
    await f.tick();
    assert.equal(f.wakes().length,state==='sent'?2:1);
    if (state==='sent') {
      assert.match(session.received.at(-1)!,/有新评审/);
      assert.doesNotMatch(session.received.at(-1)!,/出现合并冲突/);
    }
  });
}

it('FR-GIT-05 · 已经确认送达、监视记录尚未来得及更新时重启，只恢复一次计数',async t=>{
  const f=await slowReceipt(t);
  const db=f.host.app.orchestrator.store.db.raw;
  const before=db.prepare('SELECT data FROM pr_watch WHERE thread_id=?').get(f.child)!.data!;
  f.finish({state:'sent',detail:null});
  await waitFor(()=>f.host.events(f.parent).some(p=>p.type==='message.delivery' &&
    p.messageId.startsWith('pr-watch-') && p.state==='sent'),'收到原始回执');
  f.host.claude.sessions[0]!.finishTurn();
  await waitFor(()=>f.host.app.orchestrator.getThread(f.parent)?.status==='idle','提醒已处理');
  // 重建崩溃在写事件与更新监视表之间时的持久状态。
  db.prepare('UPDATE pr_watch SET data=? WHERE thread_id=?').run(before,f.child);
  for(let i=0;i<2;i++) {
    await f.host.restart();
    await f.tick();
    const result=await f.status();
    assert.deepEqual([result.state,result.wakes,result.awaitingDelivery],['watching',1,undefined]);
  }
  assert.equal(f.wakes().length,1);
});

it('FR-GIT-05 · 临时无法读取检查时先保留，确认原检查已恢复后不借旧失败唤醒',async t=>{
  const f=await scenario(t);
  const snapshot=f.remote.snapshot!;
  snapshot.checks=[{name:'baseline',summary:'',status:'failed'}];
  await f.tick();
  await waitFor(()=>f.host.app.orchestrator.getThread(f.parent)?.status==='idle','基线提醒完成');
  assert.equal(f.wakes().length,1);
  await f.host.call('thread.send',{threadId:f.parent,clientMessageId:randomUUID(),text:'ask-question'});
  await waitFor(()=>f.host.app.orchestrator.getThread(f.parent)?.status==='waiting','等待人工输入');
  snapshot.checks.push({name:'second',summary:'',status:'failed'});
  await f.tick();
  const session=f.host.claude.sessions[0]!;
  const [item]=f.host.app.orchestrator.store.listOpenInboxItems(f.parent);
  await f.host.call('inbox.resolve',{itemId:item!.id,response:{optionId:'a'}});
  await waitFor(()=>session.received.at(-1)?.endsWith(':a')===true,'人工答复到达');
  session.finishTurn();
  await waitFor(()=>f.host.app.orchestrator.getThread(f.parent)?.status==='idle','答复完成');
  snapshot.checks.pop();
  snapshot.incomplete=['checks'];
  await f.tick();
  assert.equal((await f.status()).pending,true);
  assert.equal(f.wakes().length,1);
  snapshot.incomplete=[];
  snapshot.checks.push({name:'second',summary:'',status:'passed'});
  await f.tick();
  assert.equal((await f.status()).pending,false);
  assert.equal(f.wakes().length,1);
});

it('FR-GIT-05 · 同名的检查和提交状态一条失败一条通过，不能漏报或重复唤醒', async t=>{
  const f=await scenario(t);
  f.remote.snapshot!.checks=[
    {name:'test',summary:'',status:'failed'},
    {name:'test',summary:'',status:'passed'},
  ];
  await f.tick();
  f.remote.snapshot!.checks.reverse();
  await f.tick();
  assert.equal(f.wakes().length,1);
});

it('FR-GIT-05 · 读取不到提交号时保留上一提交的失败去重，恢复后不再发旧提醒',async t=>{
  const f=await scenario(t);
  const snapshot=f.remote.snapshot!;
  snapshot.checks=[{name:'build',summary:'',status:'failed'}];
  await f.tick();
  await waitFor(()=>f.host.app.orchestrator.getThread(f.parent)?.status==='idle','第一次失败通知已结束');
  assert.equal(f.wakes().length,1);
  const head=snapshot.head;
  snapshot.head=null;
  snapshot.checks=[];
  snapshot.incomplete=['checks'];
  await f.tick();
  snapshot.head=head;
  snapshot.checks=[{name:'build',summary:'',status:'failed'}];
  snapshot.incomplete=[];
  await f.tick();
  assert.equal(f.wakes().length,1);
  snapshot.head='b'.repeat(40);
  await f.tick();
  assert.equal(f.wakes().length,2);
});

it('FR-GIT-05 / FR-PRV-17 · 额度受限不抢占名额，解除后只发送最新一条',async t=>{
  const f=await scenario(t,false,true);
  const {host,instance}=f;
  assert.ok(instance);
  const other=(await host.call('thread.create',{providerInstanceId:instance.id,cwd:host.repo})).thread;
  await host.call('thread.send',{threadId:other.id,text:'hang'});
  await waitFor(()=>host.claude.sessions[0]?.received[0]==='write:hang','账号正在执行另一条消息');
  const session=host.claude.sessions[0]!;
  session.report({type:'rateLimited',resetAt:Date.now()+3_600_000});
  f.remote.hasConflicts=true;
  await f.tick();
  assert.equal((await f.status()).deferred,'rateLimited');
  assert.equal(f.wakes().length,0);
  session.finishTurn();
  await waitFor(()=>host.app.orchestrator.getThread(other.id)?.status==='idle','正常结束后额度限制解除');
  f.remote.hasConflicts=false;
  f.remote.snapshot!.reviewIds=['after'];
  await f.tick();
  await waitFor(()=>host.claude.sessions.at(-1)?.received.some(s=>s.includes('有新评审'))===true,'送达新的评审提醒');
  await f.tick();
  assert.equal(f.wakes().length,1);
  assert.equal((await f.status()).wakes,1);
  assert.equal((await f.status()).deferred,undefined);
  assert.doesNotMatch(host.claude.sessions.at(-1)!.received[0]!,/冲突/);
});

it('FR-GIT-05 · 等审批时失败消失，原提交同名检查复跑后只通知一次实际失败',async t=>{
  const f=await scenario(t,true);
  const snapshot=f.remote.snapshot!;
  const check={name:'retry',summary:'',status:'failed'} as const;
  snapshot.checks=[check];
  await f.tick();
  assert.equal((await f.status()).pending,true);
  snapshot.checks=[{...check,status:'passed'}];
  await f.tick();
  assert.equal((await f.status()).pending,false);
  await f.answer(f.child);
  await waitFor(()=>!f.host.app.orchestrator.hasBackground(f.parent),'已完成子任务');
  await f.tick();
  assert.equal(f.wakes().length,0);
  snapshot.checks=[check];
  await f.tick();
  assert.equal(f.wakes().length,1,'待审批时消失的失败从未送达，复跑失败仍需报告');
  await waitFor(()=>f.host.app.orchestrator.getThread(f.parent)?.status==='idle','已收确认');
  snapshot.checks=[{...check,status:'passed'}];
  await f.tick();
  snapshot.checks=[check];
  await f.tick();
  assert.equal(f.wakes().length,1,'确已发送过的同一提交与同名检查不能重复报告');
});
