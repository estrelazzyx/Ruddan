import { it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ImBinding, ImRule } from '@marina/contracts';
import { local } from './provider-fixture.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';

type Delivery = {chat_id: string; text: string; reply_markup?: {inline_keyboard:{callback_data:string}[][]} };
const credentials = {secret:'mock_header_123456',botToken:'8675309:mock_bot_123456',botUsername:'Ruddan_test_bot'};
const incoming = (update_id: number,text: string,id=17,chat=123) => ({update_id,message:{from:{id},chat:{id:chat},text}});
const choice = (update_id: number,data: string,id=25,chat=123) => ({
  update_id, callback_query:{id:'cq-'+update_id, data,from:{id},message:{from:{id:8675309},chat:{id:chat}}},
});
const edit = (b: ImBinding) => ({id:b.id,expectedRevision:b.revision});

async function setup(t: TestContext,override:Partial<ImRule>={}) {
  const deliveries: Delivery[]=[];
  const errors={failed:false};
  const f=await jobHost(t,{imFetch:async (url,init)=>{
    assert.equal(String(url),'https://api.telegram.org/bot'+credentials.botToken+'/sendMessage');
    if(errors.failed) throw new Error(credentials.botToken);
    deliveries.push(JSON.parse(String(init?.body)));
    return Response.json({ok:true});
  }});
  const listen=async()=>{ const detail=await f.app.listen(0); return detail.url; };
  let base=await listen();
  const rule: ImRule={
    platform:'telegram',environmentId:f.app.getStatus().environmentId,name:'测试机器人',projectId:f.repo,driverId:'claude',
    model:'example-model',chatIds:['123','456'],senderIds:['17'],approverIds:['25'],enabled:true,privacy:false,locale:'zh',...override,
  };
  const params={binding:rule,credentials,commandId:randomUUID()};
  const {binding}=await f.call('im.save',params);
  const post=async (update:unknown,secret=credentials.secret,path=binding.callbackPath)=>{
    return fetch(base+path,{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':secret,'Content-Type':'application/json'},
      body: typeof update==='string'?update:JSON.stringify(update)});
  };
  const restart=async()=>{await f.restart(); base=await listen();};
  const current=()=>f.app.ctx.bots.repo.list(base);
  const settled=async()=>waitFor(()=>!current().recent.some(row=>['working','queued'].includes(row.state)),'机器人队列完成');
  const waitStarted=()=>waitFor(()=>f.claude.sessions.length>0,'收到消息并启动');
  const waiting=()=>waitFor(()=>deliveries.some(item=>item.reply_markup),'收到带审批按钮的消息');
  return {f,deliveries,binding,rule,params,errors,current,post,restart,settled,waitStarted,waiting};
}

it('启用的机器人占用智能体账号，重启后也不会误删，暂停后可释放且不得静默回退到其他账号',async t=>{
  const { f,binding,rule,restart,post } = await setup(t);
  const {instance}=await f.call('provider.saveInstance',{config:{
    label:'机器人专用账号',driverId:'claude',program:process.execPath,dataDir:null,args:[],env:{},maxConcurrentTurns:1,
  }});
  const selected={...rule,providerInstanceId:instance.id};
  const saved=await f.call('im.save',{binding:selected,commandId:randomUUID(),edit:edit(binding)});
  const remove=()=>f.call('provider.removeInstance',{id:instance.id,expectedUpdatedAt:instance.updatedAt});
  const profile=async ()=>(await f.call('provider.instanceSettings',{})).instances.find(row=>row.id===instance.id)!;
  assert.equal((await profile()).referenced,true);
  assert.equal((await profile()).usedByBot,true);
  await restart();
  await assert.rejects(remove(),{code:'conflict'});
  const paused=await f.call('im.save',{binding:{...selected,enabled:false},commandId:randomUUID(),edit:edit(saved.binding)});
  assert.equal((await profile()).referenced,false);
  assert.equal((await profile()).usedByBot,undefined);
  await remove();
  await assert.rejects(f.call('im.save',{binding:selected,commandId:randomUUID(),edit:edit(paused.binding)}),{code:'not_found'});
  await post(incoming(201,'ruddan run 不能切回默认账号'));
  assert.equal(f.app.orchestrator.listThreads().length,0);
});

it('FR-ORG-07/08 · Telegram HTTP 派活、同一会话内一次性审批与人工留痕，入口去重跨重启',async t=>{
  const {f,post,deliveries,settled,waiting,current,restart,params,binding}=await setup(t);
  assert.equal((await f.call('im.save',params)).binding.id,binding.id);
  assert.equal(current().platforms.length,6);
  const first=incoming(1,'/ruddan@Ruddan_test_bot run ask-permission');
  const responses=await Promise.all([post(first),post(first)]);
  assert.ok(responses.every(r=>r.ok));
  await waiting();
  const session=f.claude.sessions[0]!;
  assert.equal(f.claude.sessions.length,1);
  assert.deepEqual(session.received,['write:ask-permission']);
  const thread=f.app.orchestrator.listThreads()[0]!;
  assert.equal(thread.mode,'supervised');
  assert.equal(thread.model,'example-model');
  assert.equal((await f.call('delegation.list',{threadId:thread.id})).createBlocked,'im');
  await assert.rejects(f.call('delegation.create',{threadId:thread.id,driverId:'codex',commandId:randomUUID(),
    prompt:'外部消息不能扩大执行范围'}),{code:'permission_denied'});
  assert.equal(thread.projectId,f.repo);
  assert.ok(f.events(thread.id).some(p=>p.type==='notice' && p.source?.external && p.source.origin==='im'));
  await assert.rejects(f.call('thread.setMode',{threadId:thread.id,mode:'fullAccess'}),{code:'permission_denied'});
  const card=deliveries.find(item=>item.reply_markup)!;
  const approve=card.reply_markup!.inline_keyboard[0]![0]!.callback_data;
  assert.equal(String(card.chat_id),'123');
  assert.match(approve,/^approval:[a-zA-Z0-9_-]{20,40}:approve$/);
  const [item]=f.app.orchestrator.store.listOpenInboxItems(thread.id);
  assert.ok(!approve.includes(item!.id));
  await post(choice(2,approve,17));
  await post(choice(3,approve,25,456));
  await post(incoming(4,'ruddan approve '+item!.id,25));
  await settled();
  assert.deepEqual(session.received,['write:ask-permission']);
  const ack=await post(choice(5,approve));
  assert.deepEqual(await ack.json(),{method:'answerCallbackQuery',callback_query_id:'cq-5'});
  await post(choice(6,approve.replace(':approve',':reject')));
  await settled();
  assert.equal(f.app.orchestrator.store.listOpenInboxItems(thread.id).length,0);
  assert.deepEqual(session.received,['write:ask-permission','respond:req-1-1:allow']);
  assert.ok(f.events(thread.id).some(p=>p.type==='inbox.resolved' && p.by==='im:telegram:25'));
  session.finishTurn();
  await waitFor(()=>deliveries.some(row=>row.text.includes('执行已结束')),'任务结果');
  const count=deliveries.length;
  await f.call('thread.send',{threadId:thread.id,text:'ask-question'});
  await waitFor(()=>f.app.orchestrator.getThread(thread.id)?.status==='waiting','私有后续回合');
  assert.equal(deliveries.length,count,'禁止后续本机内容外发');
  await restart();
  await post(first);
  await post(choice(5,approve));
  await settled();
  assert.equal(f.app.orchestrator.listThreads().length,1);
  assert.equal(f.claude.sessions.length,1);
  assert.equal(deliveries.length,count);
});

it('机器人 · 未验证、非白名单、非命令、重复参数和超大包都不触发工作',async t=>{
  const {f,post,deliveries,binding,current}=await setup(t);
  const event=incoming(5,'ruddan run hang');
  assert.equal((await post(event,'wrong')).ok,false);
  assert.equal((await post(event,undefined,binding.callbackPath+'?x=1&x=2')).status,400);
  assert.equal((await post('x'.repeat(1_048_577))).status,413);
  for(const input of [incoming(1,'ruddan run hang',25),incoming(2,'ruddan run hang',17,-999),incoming(3,'hang'),
    incoming(4,'/ruddan@Different_bot run hang')]) assert.ok((await post(input)).ok);
  assert.equal(current().recent.length,0);
  assert.equal(f.app.orchestrator.listThreads().length,0);
  assert.equal(deliveries.length,0);
});

it('FR-ORG-13 · 配置仅本机可操作，凭据不进数据库、RPC 返回或诊断，旧修订不能覆盖新配置',async t=>{
  const {f,params,binding,rule,post,current}=await setup(t);
  for (const method of ['im.list','im.save','im.remove','im.retry']) {
    await assert.rejects(f.raw(method,{}, {...local,sessionId:'paired'}),{code:'permission_denied'});
  }
  const dir=join(f.dir,'host','im-credentials');
  const names=readdirSync(dir);
  assert.equal(names.length,1);
  if(process.platform!=='win32') assert.equal(statSync(join(dir,names[0]!)).mode&0o777,0o600);
  for(const value of [credentials.secret,credentials.botToken]) {
    assert.ok(!JSON.stringify(await f.call('im.list',{})).includes(value));
    for(const path of readdirSync(join(f.dir,'host')).filter(n=>n.startsWith('marina.db'))) {
      assert.ok(!readFileSync(join(f.dir,'host',path)).includes(value));
    }
  }
  for(const patch of [{environmentId:'foreign'},{projectId:f.dir},{senderIds:[]},{chatIds:['*']},{command:['not-allowed']}]){
    await assert.rejects(f.raw('im.save',{...params,binding:{...rule,...patch},commandId:randomUUID()}),{code:'invalid_params'});
  }
  const paused=(await f.call('im.save',{binding:{...rule,enabled:false},edit:edit(binding),commandId:randomUUID()})).binding;
  assert.equal((await post(incoming(100,'ruddan run test'))).status,404);
  await assert.rejects(f.call('im.remove',edit(binding)),{code:'conflict'});
  await f.call('im.remove',edit(paused));
  assert.equal(current().bindings.length,0);
  assert.equal(readdirSync(dir).length,0);
});

it('机器人 · 主机隐私开启后，旧按钮失效，敏感内容和按钮都不会发出',async t=>{
  const {f,post,deliveries,waiting,settled}=await setup(t);
  await post(incoming(1,'ruddan run ask-permission'));
  await waiting();
  const action=deliveries.find(item=>item.reply_markup)!.reply_markup!.inline_keyboard[0]![0]!.callback_data;
  await f.call('settings.update',{patch:{notifications:{privacyMode:true}}});
  deliveries.length=0;
  await post(incoming(2,'ruddan approve '+action.split(':')[1],25));
  await post(incoming(3,'ruddan run ask-permission'));
  await waitFor(()=>f.claude.sessions.length===2,'第二个任务');
  await settled();
  assert.ok(deliveries.length>0);
  assert.doesNotMatch(JSON.stringify(deliveries),/npm test|ask-permission|reply_markup|approval:/);
  assert.equal(f.app.orchestrator.store.listOpenInboxItems().length,2);
});

it('机器人 · 失败通知手动重发不会重复派活，只有当前待办可操作，文字拒绝一次',async t=>{
  const {f,post,deliveries,errors,settled,binding,current,waitStarted,waiting}=await setup(t);
  errors.failed=true;
  await post(incoming(10,'ruddan run ask-permission'));
  await waitStarted();
  await waitFor(()=>current().recent.some(a=>a.action==='approval' && a.canRetry),'投递失败留痕');
  await settled();
  const retry=current().recent.find(a=>a.action==='approval' && a.canRetry)!;
  assert.doesNotMatch(JSON.stringify(current()),/mock_bot|mock_header/);
  errors.failed=false;
  const r={...edit(binding),deliveryId:retry.id};
  await f.call('im.retry',r);
  await waiting();
  await assert.rejects(f.call('im.retry',r),{code:'conflict'});
  assert.equal(f.claude.sessions.length,1);
  const token=deliveries.find(item=>item.reply_markup)!.reply_markup!.inline_keyboard[0]![0]!.callback_data.split(':')[1]!;
  await post(incoming(11,'ruddan reject '+token,25));
  await settled();
  assert.deepEqual(f.claude.sessions[0]!.received,['write:ask-permission','respond:req-1-1:deny']);
});

it('相同设置回执重投不取消正在发送的消息，暂停才会中止该配置的发送', async t=>{
  let signal:AbortSignal|undefined;
  const f=await jobHost(t,{imFetch:async (_url,init)=>{
    signal=init?.signal??undefined;
    return new Promise<Response>((_,reject)=>signal?.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true}));
  }});
  const {url}=await f.app.listen(0);
  const rule:ImRule={platform:'telegram',environmentId:f.app.getStatus().environmentId,name:'重投测试',projectId:f.repo,
    driverId:'claude',chatIds:['123'],senderIds:['17'],approverIds:['25'],enabled:true,privacy:false,locale:'zh'};
  const params={commandId:randomUUID(),credentials,binding:rule};
  const {binding}=await f.call('im.save',params);
  assert.ok((await fetch(url+binding.callbackPath,{method:'POST',
    headers:{'X-Telegram-Bot-Api-Secret-Token':credentials.secret,'Content-Type':'application/json'},
    body:JSON.stringify(incoming(111,'ruddan run ask-permission'))})).ok);
  await waitFor(()=>!!signal,'正在发送');
  const replay=await f.call('im.save',params);
  assert.equal(replay.binding.revision,binding.revision);
  assert.equal(signal?.aborted,false);
  await f.call('im.save',{binding:{...rule,enabled:false},commandId:randomUUID(),edit:edit(binding)});
  assert.equal(signal?.aborted,true);
  assert.equal(f.claude.sessions.length,1);
});

it('一条派活卡在程序解析时，同一机器人的审批和另一机器人的派活仍能完成，暂停使旧队列失效',async t=>{
  const { f,binding,rule,post,deliveries,waiting,current,settled }=await setup(t);
  const second=await f.call('im.save',{binding:{...rule,name:'另一配置',driverId:'codex'},credentials,commandId:randomUUID()});
  await post(incoming(1001,'ruddan run ask-permission'));
  await waiting();
  const approve=deliveries.find(d=>d.reply_markup)!.reply_markup!.inline_keyboard[0]![0]!.callback_data;
  const gate=f.pauseNextLaunch();
  try {
    await post(incoming(1002,'ruddan run 暂停中'));
    await waitFor(gate.entered,'等待原配置的程序解析');
    await post(incoming(1003,'ruddan run 保持顺序'));
    await post(choice(1004,approve));
    await post(incoming(1005,'ruddan run 独立任务'),credentials.secret,second.binding.callbackPath);
    await waitFor(()=>f.claude.sessions[0]?.received[1]?.endsWith(':allow')===true,'原有待办的审批不受阻');
    await waitFor(()=>f.codex.sessions.length===1,'不等待其他机器人配置的解析');
    assert.equal(gate.calls(),2,'同一配置不能越过前一条派活');
    await f.call('im.save',{binding:{...rule,enabled:false},edit:edit(binding),commandId:randomUUID()});
  } finally {gate.release();}
  await settled();
  assert.equal(f.app.orchestrator.listThreads().length,2);
  assert.equal(f.claude.sessions.length,1);
  assert.equal(current().recent.filter(r=>r.direction==='in'&&r.state==='cancelled').length,2);
});

it('重启核对已提交的派活和审批回执，无明确证据的入站记录维持未知，不重新执行',async t=>{
  const { f,post,deliveries,waiting,current,settled,restart }=await setup(t);
  await post(incoming(1101,'ruddan run ask-permission'));
  await waiting();
  const reject=deliveries.find(d=>d.reply_markup)!.reply_markup!.inline_keyboard[0]![1]!.callback_data;
  await post(choice(1102,reject));
  await settled();
  const before=current().recent.filter(r=>r.direction==='in');
  assert.equal(before.length,2);
  const thread=f.app.orchestrator.listThreads()[0]!;
  const agent=f.claude.sessions[0]!;
  assert.deepEqual(agent.received,['write:ask-permission','respond:req-1-1:deny']);
  agent.finishTurn();
  await waitFor(()=>f.app.orchestrator.getThread(thread.id)?.status==='idle','任务已结算');
  await settled();
  // 模拟命令回执已提交，机器人活动记录还没来得及写入最终状态。
  const db=f.app.ctx.bots.repo.db;
  db.prepare("UPDATE im_inputs SET state='working',thread=NULL").run();
  db.prepare(`INSERT INTO im_inputs(id,binding,revision,event,actor,chat,action,content,state,at,thread) SELECT 'no-proof',binding,revision,'no-proof',actor,chat,action,
    'unknown text','working',at,NULL FROM im_inputs WHERE action='run'`).run();
  await restart();
  const restored=current().recent.filter(r=>r.direction==='in');
  for(const row of before) assert.equal(restored.find(r=>r.id===row.id)?.state,row.state,row.action);
  assert.equal(restored.find(r=>r.id==='no-proof')?.state,'uncertain');
  assert.equal(f.app.ctx.bots.repo.db.prepare('SELECT 1 FROM im_inputs WHERE content IS NOT NULL').get(),undefined);
  assert.equal(f.claude.sessions.length,1);
  assert.equal(f.app.orchestrator.listThreads().length,1);
  assert.equal(agent.received.length,2);
});

const referencePattern = /\bR-[A-F0-9]{10}\b/g;
const codesOf = (text:string) => text.match(referencePattern) ?? [];

it('FR-ORG-07 · 机器人多任务的任务号对应派活、审批与结果，查询不会变成新任务或审批',async t=>{
  const {f,post,deliveries,current,settled,restart}=await setup(t);
  let seq=5100;
  const send=async (body:string,from=17,chat=123)=>{
    const at=deliveries.length;
    assert.ok((await post(incoming(seq++,body,from,chat))).ok);
    await settled();
    return deliveries.slice(at);
  };
  const one=await send('ruddan run ask-permission');
  const card=one.find(d=>d.reply_markup)!;
  const first=codesOf(card.text)[0]!;
  assert.ok(first,'审批卡应有可追溯的任务号');
  const key=card.reply_markup!.inline_keyboard[0]![0]!.callback_data;
  assert.ok(!key.includes(first));
  const initial=current().recent.find(row=>row.action==='run')!;
  const id=initial.threadId!;
  assert.ok(id && !id.includes(first));
  assert.equal(initial.taskRef,first);
  assert.ok(f.app.orchestrator.getThread(id)!.title.includes(first));
  assert.ok(one.length>=2 && one.every(d=>codesOf(d.text)[0]===first),'派活回执和审批卡使用同一任务号');
  const two=await send('/ruddan@Ruddan_test_bot run ask-question');
  const second=codesOf(two[0]!.text)[0]!;
  assert.ok(second && second!==first && two.every(d=>codesOf(d.text)[0]===second));
  const list=await send('/ruddan status');
  assert.equal(list.length,1);
  assert.deepEqual(codesOf(list[0]!.text),[second,first]);
  assert.match(list[0]!.text,/等待回答/);
  assert.match(list[0]!.text,/等待审批/);
  assert.doesNotMatch(JSON.stringify(list),/npm test|ask-permission|ask-question|req-1|reply_markup|approval:|方案/);
  const pasted=await send('ruddan status '+card.text.split('\n')[0]);
  assert.deepEqual(codesOf(pasted[0]!.text),[first]);
  assert.match(pasted[0]!.text,/等待审批/);
  const query=incoming(seq++,'ruddan status '+first.toLowerCase());
  const before=deliveries.length;
  await Promise.all([post(query),post(query)]);
  await settled();
  assert.equal(deliveries.length,before+1);
  assert.deepEqual(codesOf(deliveries.at(-1)!.text),[first]);
  assert.equal(f.claude.sessions.length,2);
  assert.equal(f.app.orchestrator.store.listOpenInboxItems(id).length,1);
  await send('ruddan approve '+first,25);
  assert.equal(f.app.orchestrator.store.listOpenInboxItems(id).length,1);
  await post(choice(seq++,key));
  await settled();
  assert.deepEqual(codesOf(deliveries.at(-1)!.text),[first]);
  f.claude.sessions[0]!.finishTurn();
  await waitFor(()=>deliveries.some(d=>d.text.includes('执行已结束')),'等待已结束通知');
  assert.deepEqual(codesOf(deliveries.at(-1)!.text),[first]);
  await f.call('thread.send',{threadId:id,text:'ask-question'});
  await waitFor(()=>f.app.orchestrator.getThread(id)?.status==='waiting','本人后续私聊');
  const status=async()=> (await send('ruddan status '+first))[0]!.text;
  assert.match(await status(),/本轮已结束/);
  await restart();
  assert.match(await status(),/本轮已结束/,'重启后仍只显示机器人原始回合');
  assert.equal(f.claude.sessions.length,2,'状态查询不启动会话');
});

it('FR-ORG-07 · 状态查询不跨发起人、会话或配置版本，隐私模式不透出任务号',async t=>{
  const {f,post,deliveries,rule,binding,settled}=await setup(t,{senderIds:['17','18']});
  let seq=5200;
  const ask=async (body:string,who=17,chat=123)=>{
    const n=deliveries.length;
    await post(incoming(seq++,body,who,chat));
    await settled();
    return deliveries.slice(n).map(row=>row.text).join('\n');
  };
  const done=await ask('ruddan run secret-prompt');
  const id=codesOf(done)[0];
  assert.ok(id);
  const query='ruddan status '+id;
  const miss=await ask(query,18);
  assert.match(miss,/没有可查询的任务/);
  assert.equal(await ask(query,17,456),miss);
  assert.equal(await ask('ruddan status R-0000000000'),miss);
  assert.equal(await ask(query,25),'','仅审批人不能查他人的任务');
  assert.doesNotMatch(await ask('ruddan status'),/secret-prompt/);
  await f.call('settings.update',{patch:{notifications:{privacyMode:true}}});
  const hidden=await ask(query);
  assert.match(hidden,/隐私/);
  assert.deepEqual(codesOf(hidden),[]);
  assert.equal(await ask('ruddan status R-0000000000'),hidden);
  assert.deepEqual(codesOf(await ask('ruddan run ask-permission')),[]);
  assert.equal(deliveries.some(row=>row.reply_markup),false);
  await f.call('settings.update',{patch:{notifications:{privacyMode:false}}});
  await f.call('im.save',{commandId:randomUUID(),edit:edit(binding),binding:{...rule,name:'新绑定'}});
  assert.equal(await ask(query),miss);
  assert.equal(f.claude.sessions.length,2);
});

for (const interrupted of [false,true]) it('FR-ORG-07 / FR-WS-07 · 机器人补存检查点，跨重启无二次执行 · '+
  (interrupted?'提醒发送失败且进程已退出':'正常提醒'),async t=>{
  const {f,post,deliveries,current,settled,restart,binding,errors}=await setup(t);
  await post(incoming(6010,'ruddan run hang'));
  await settled();
  const [thread]=f.app.orchestrator.listThreads();
  const ref=current().tasks?.[0]?.taskRef;
  assert.ok(thread && ref);
  const dir=join(f.repo,'.git/refs/marina/checkpoints',thread.id);
  mkdirSync(dir,{recursive:true});
  const lock=join(dir,'1.lock');
  writeFileSync(lock,'only in a temporary repository');
  writeFileSync(join(f.repo,'review.md'),'first round');
  errors.failed=interrupted;
  f.claude.sessions[0]!.finishTurn();
  await waitFor(()=>f.app.orchestrator.getThread(thread.id)?.statusReason==='checkpoint-failed','临时 Git 引用被锁定');
  await settled();
  const issues=()=>current().recent.filter(r=>r.action==='failed' && r.direction==='out');
  assert.equal(issues().length,1,'同一处补存问题只通知一次');
  const reminder=issues()[0]!;
  if (interrupted) {
    assert.equal(reminder.canRetry,true);
    errors.failed=false;
    f.claude.sessions[0]!.exit(0);
    await new Promise<void>(resolve=>setImmediate(resolve));
    await settled();
  } else assert.match(deliveries.at(-1)!.text,/补存本轮检查点/);
  assert.equal(current().tasks?.[0]?.state,'checkpoint');
  assert.equal(current().bindings[0]?.activeJobs,1);
  await restart();
  await post(incoming(6011,'ruddan status '+ref));
  await settled();
  assert.match(deliveries.at(-1)!.text,/等待补存检查点/);
  unlinkSync(lock);
  await f.call('checkpoint.retry',{threadId:thread.id,turnId:'1'});
  await waitFor(()=>current().recent.some(r=>r.action==='ready' && r.state==='sent'),'补存成功后补发结果通知');
  await post(incoming(6012,'ruddan status '+ref));
  await settled();
  assert.match(deliveries.at(-1)!.text,/本轮已结束/);
  assert.equal(current().tasks?.[0]?.taskRef,ref);
  assert.equal(issues().length,1);
  assert.equal(issues()[0]?.state,interrupted?'stale':'sent');
  assert.equal(issues()[0]?.canRetry,false);
  await assert.rejects(f.call('im.retry',{...edit(binding),deliveryId:reminder.id}),{code:'conflict'});
  assert.equal(current().recent.filter(r=>r.action==='ready').length,1);
  assert.deepEqual(f.claude.sessions.map(s=>s.received),[['write:hang']]);
});

it('FR-ORG-07 / FR-INB-10 · 等后台收尾再通知，区分停止、失败和未核实，不把后续本机对话回传',async t=>{
  const {f,post,deliveries,current,settled}=await setup(t);
  let n=6200;
  const start=async()=>{
    await post(incoming(++n,'ruddan run hang'));
    await settled();
    const task=current().tasks![0]!;
    assert.ok(task.taskRef);
    assert.equal(task.state,'running');
    return {task,agent:f.claude.sessions.at(-1)!};
  };
  const check=async(ref:string|null,status:RegExp)=>{
    await post(incoming(++n,'ruddan status '+ref));
    await settled();
    assert.match(deliveries.at(-1)!.text,status);
  };
  const {task,agent}=await start();
  agent.report({type:'background.started',taskId:'worker',scope:'session',name:'private detail'});
  agent.finishTurn();
  await waitFor(()=>f.app.orchestrator.getThread(task.threadId)?.statusReason==='background:running','父轮结束，后台仍在工作');
  assert.equal(current().tasks![0]!.state,'running');
  assert.equal(current().recent.filter(r=>r.action==='ready').length,0);
  await check(task.taskRef,/进行中/);
  agent.report({type:'background.ended',taskId:'worker'});
  await waitFor(()=>current().recent.some(r=>r.action==='ready'&&r.state==='sent'),'后台也结束');
  assert.equal(current().tasks![0]!.state,'ready');
  const stopped=await start();
  await f.call('thread.stop',{threadId:stopped.task.threadId});
  await waitFor(()=>current().tasks![0]!.state==='stopped','停止已核实');
  await check(stopped.task.taskRef,/已停止/);
  const failed=await start();
  failed.agent.report({type:'turn.ended',reason:'error',message:'private detail'});
  await waitFor(()=>current().tasks![0]!.state==='failed','失败已核实');
  await check(failed.task.taskRef,/未完成/);
  const uncertain=await start();
  uncertain.agent.report({type:'background.started',taskId:'job',scope:'session',name:'private detail'});
  uncertain.agent.finishTurn();
  uncertain.agent.report({type:'background.ended',taskId:'job',outcome:'unconfirmed'});
  await waitFor(()=>current().tasks![0]!.state==='unknown','后台未核实');
  await check(uncertain.task.taskRef,/待核实/);
  assert.equal(current().bindings[0]!.activeJobs,0);
  await f.call('thread.send',{threadId:task.threadId,text:'ask-permission'});
  await waitFor(()=>f.app.orchestrator.getThread(task.threadId)?.status==='waiting','本机新回合在等待');
  await check(task.taskRef,/本轮已结束/);
  assert.equal(deliveries.filter(d=>d.reply_markup).length,0);
  assert.doesNotMatch(JSON.stringify(deliveries),/private detail|ask-permission/);
});
