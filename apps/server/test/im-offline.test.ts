/** FR-ORG-15. 两台独立回环服务；所有平台输出都只送入内存。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { listenReceiver } from '../src/im/relay/transport.ts';
import { DAY } from '../src/im/relay/protocol.ts';
import { jobHost } from './job-host.ts';
import { local } from './provider-fixture.ts';
import { waitFor } from './helpers.ts';

const credentials={secret:'test-secret',botToken:'321:never-over-network'};
const token='unit-test-receiver-'+ 'x'.repeat(32);
const route={platform:'telegram' as const,...credentials};
type Notice={text:string;message_thread_id?:number;reply_markup?:{inline_keyboard:{callback_data:string}[][]}};

async function fixture(t:TestContext,privacy=false) {
  const sent:Notice[]=[],hostSent:Notice[]=[];
  let url='';
  let lose=false,intercept=false;
  let drop=false;
  const host=await jobHost(t,{imFetch:async(input,init)=>{
    const target=new URL(String(input));
    if (target.hostname==='127.0.0.1' && target.origin===url) {
      assert.match(target.pathname,/^\/api\/im-receiver\//);
      assert.equal(init?.redirect,'error');
      assert.doesNotMatch(String(init?.body),/test-secret|never-over-network|private-task|projectId/);
      if (drop) throw new Error('模拟故障');
      if (lose && String(init?.body).includes('"ack":')) {
        lose=false;
        throw new Error('回执未达');
      }
      const answer=await fetch(input,init);
      if (intercept && answer.status===200) {
        const received=await answer.clone().json() as {delivery:unknown};
        if (received.delivery) {
          intercept=false;
          await answer.body?.cancel();
          throw new Error('派活送达前连接中断');
        }
      }
      return answer;
    }
    assert.equal(target.host,'api.telegram.org');
    hostSent.push(JSON.parse(String(init?.body)));
    return Response.json({ok:true});
  }});
  const rule={name:'临时收件',platform:'telegram' as const,projectId:host.repo,environmentId:host.app.getStatus().environmentId,
    driverId:'claude',chatIds:['-12'],senderIds:['17','18'],approverIds:['25'],enabled:true,privacy,locale:'zh' as const};
  const first=await host.call('im.save',{commandId:randomUUID(),credentials,binding:rule});
  const id=first.binding.id;
  const database=join(host.dir,'private-relay.db');
  const open=async(port=0)=>listenReceiver({database,bindings:[{id,token,credentials:route}],waitMs:800,
    fetch:async(input,init)=>{
      assert.equal(new URL(String(input)).host,'api.telegram.org');
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ok:true});
    }},port);
  let listener=await open();
  t.after(async()=>{await listener.close();});
  url=listener.url;
  const params={commandId:randomUUID(),binding:rule,edit:{id,expectedRevision:first.binding.revision},relay:{url,token}};
  const {binding}=await host.call('im.save',params);
  const current=()=>host.app.ctx.bots.repo.list('');
  const offline=()=>current().offline!;
  const edit={id,expectedRevision:binding.revision};
  const endpoint=url+binding.callbackPath;
  const ready=async()=>waitFor(()=>current().bindings[0]?.relay?.state==='online','自托管收件机已连接');
  await ready();
  const stop=async()=>{
    const app=host.app;
    await app.close();
    // 已显式完全停机，测试夹具下次 restart 只需重新打开同一数据目录。
    t.mock.method(app,'close',async()=>{});
  };
  const start=async()=>{await host.restart();await ready();};
  const reboot=async()=>{await listener.close();listener=await open(Number(new URL(url).port));};
  let seq=1;
  async function post(text:string,opts:{actor?:number;topic?:number;event?:number;button?:boolean;target?:string}={}) {
    const n=opts.event??seq++;
    const from={id:opts.actor??17};
    const message={chat:{id:-12,type:'supergroup'},message_id:n,is_topic_message:true,message_thread_id:opts.topic??33};
    const response=await fetch(opts.target??endpoint,{method:'POST',redirect:'error',headers:{
      'x-telegram-bot-api-secret-token':credentials.secret,connection:'close',
    },body:JSON.stringify({update_id:n,...(opts.button?
      {callback_query:{id:'cb'+n,message:{...message,from:{id:321}},from,data:text}}:
      {message:{...message,from,text:'ruddan '+text}})})});
    await response.text();
    return response.status;
  }
  return {host,current,params,edit,rule,binding,database,url,ready,stop,start,offline,post,reboot,hostSent,sent,
    miss:()=>{intercept=true;},lose:()=>{lose=true;},block:(v:boolean)=>{drop=v;}};
}

it('收件机 · 执行主机完全停止且收件机重启，冷开零派发，双窗明确启动和重复回调合计一次',async t=>{
  const {host,stop,start,binding,edit,post,offline,current,sent,reboot,database,hostSent}=await fixture(t);
  await stop();
  assert.equal(await post('run private-task',{event:40}),200);
  await post('run private-task',{event:40});
  await post('run unallowed',{actor:999});
  await waitFor(()=>sent.length===1,'已排队提示');
  assert.equal(sent[0]!.message_thread_id,33);
  assert.match(sent[0]!.text,/环境离线，任务已排队/);
  assert.doesNotMatch(sent[0]!.text,/private-task|test-secret/);
  const disk=readFileSync(database);
  for (const secret of [token,credentials.secret,'private-task',credentials.botToken]) assert.equal(disk.includes(secret),false);
  await reboot();
  await post('run private-task',{event:40});
  await start();
  await waitFor(()=>offline().length===1,'待核对');
  const pending=offline()[0]!;
  assert.equal(pending.bindingId,binding.id);
  assert.equal(pending.expiresAt-pending.receivedAt,DAY);
  assert.doesNotMatch(JSON.stringify(current()),/private-task|test-secret|unit-test-receiver/);
  assert.equal(host.claude.sessions.length,0);
  const params={...edit,inputId:pending.id};
  assert.deepEqual(await host.call('im.inspectOffline',params),{actor:'17',chatId:'-12',topicId:'33',prompt:'private-task'});
  await host.restart();
  assert.equal(host.claude.sessions.length,0);
  const click=()=>host.call('im.resolveOffline',{...params,decision:'start'});
  const outcomes=await Promise.allSettled([click(),click()]);
  assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1);
  assert.equal(outcomes.filter(o=>o.status==='rejected').length,1);
  await waitFor(()=>host.claude.sessions.length===1 && hostSent.length>0,'只派发确认过的一项');
  assert.equal(offline().length,0);
  await post('run private-task',{event:40});
  assert.equal(sent.length,1);
  assert.deepEqual(host.claude.sessions[0]?.received,['write:private-task']);
  assert.equal(host.app.orchestrator.listThreads()[0]?.mode,'supervised');
  assert.equal(hostSent[0]?.message_thread_id,33);
});

it('收件机 · 本人同一话题才能撤回，授权审批、离线派活、查询分别处理',async t=>{
  const {host,stop,start,post,sent,offline,current}=await fixture(t);
  await stop();
  await post('run hang');
  await waitFor(()=>sent.length===1,'离线确认');
  const code=sent[0]!.text.match(/Q-[0-9A-F]{16}/)?.[0];
  assert.ok(code);
  await post('cancel '+code,{topic:44});
  await post('cancel '+code,{actor:18});
  await post('status');
  assert.match(sent[1]!.text,/无法确认/);
  assert.match(sent[2]!.text,/无法确认/);
  assert.match(sent[3]!.text,/1 项/);
  await post('cancel '+code);
  assert.match(sent[4]!.text,/已在同步前撤回/);
  await post('approval:abc:approve',{actor:25,button:true,event:90});
  assert.match(sent[5]!.text,/审批未生效、未排队/);
  await post('run unauthorized',{actor:49});
  await start();
  await post('approval:abc:approve',{actor:25,button:true,event:90});
  assert.equal(sent.length,6);
  assert.equal(offline().length,0);
  assert.equal(current().recent.length,0);
  assert.equal(host.claude.sessions.length,0);
});

it('收件机 · 在线直接派活与审批、直连路径互斥，断线不重放决定',async t=>{
  const {host,post,hostSent,current,binding,offline}=await fixture(t);
  const localUrl=(await host.app.listen(0)).url;
  assert.equal(await post('run ask-permission',{target:localUrl+binding.callbackPath}),404);
  await post('run ask-permission',{event:200});
  await waitFor(()=>hostSent.some(m=>m.reply_markup),'审批卡已发送');
  const token=hostSent.find(m=>m.reply_markup)?.reply_markup?.inline_keyboard[0]?.[0]?.callback_data;
  assert.ok(token);
  await post(token,{actor:25,button:true,event:202});
  await post(token,{actor:25,button:true,event:202});
  await waitFor(()=>current().recent.some(x=>x.action==='approval' && x.direction==='in' && x.state==='replied'),'本机已确认');
  assert.deepEqual(host.claude.sessions[0]!.received,['write:ask-permission','respond:req-1-1:allow']);
  assert.equal(offline().length,0);
});

it('收件机 · 过期、停用与改绑清除原文，非本机访问和旧绑定确认均无法启动',async t=>{
  const {host,post,edit,rule,stop,start,offline,sent}=await fixture(t,true);
  await stop();
  await post('run first-private');
  await post('run second-private');
  await post('run third-private');
  assert.doesNotMatch(JSON.stringify(sent),/Q-|first-private|second-private|third-private/);
  await start();
  await waitFor(()=>offline().length===3,'收到三项');
  const [a,b,c]=offline();
  const first={...edit,inputId:a!.id};
  for (const method of ['im.inspectOffline','im.resolveOffline']) {
    await assert.rejects(host.raw(method,{...first,decision:'start'},{...local,sessionId:'device'}),{code:'permission_denied'});
  }
  await assert.rejects(host.call('im.inspectOffline',{...first,expectedRevision:'changed'}),{code:'conflict'});
  await host.call('im.resolveOffline',{...first,decision:'discard'});
  await assert.rejects(host.call('im.resolveOffline',{...first,decision:'start'}),{code:'conflict'});
  const db=host.app.ctx.bots.repo.db;
  db.prepare('UPDATE im_inputs SET at=? WHERE id=?').run(host.app.orchestrator.now()-DAY,b!.id);
  await assert.rejects(host.call('im.resolveOffline',{...edit,inputId:b!.id,decision:'start'}),{code:'conflict'});
  assert.equal(offline().length,1);
  const paused=await host.call('im.save',{binding:{...rule,enabled:false},edit,commandId:randomUUID()});
  assert.equal(paused.binding.relay?.state,'paused');
  await assert.rejects(host.call('im.inspectOffline',{...edit,inputId:c!.id}),{code:'conflict'});
  assert.equal(offline().length,0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM im_inputs WHERE content IS NOT NULL").get()?.n,0);
  assert.equal(host.claude.sessions.length,0);
});

it('收件机 · 本机接收后回执丢失，同一请求不会重复执行或出现第二条待核对',async t=>{
  const {host,current,ready,post,lose,offline,hostSent}=await fixture(t);
  lose();
  await post('run hang',{event:100});
  await waitFor(()=>current().bindings[0]?.relay?.state==='offline','丢回执后显示断开');
  await ready();
  await post('status');
  await waitFor(()=>hostSent.some(m=>m.text.includes('进行中')),'重新查询原任务');
  assert.equal(host.claude.sessions.length,1);
  assert.equal(offline().length,0);
  assert.equal(current().recent.filter(x=>x.direction==='in' && x.action==='run').length,1);
  assert.equal(hostSent.some(m=>m.text.includes('等待核对')),false);
});

it('收件机 · 本机尚未收到派活时断线，恢复需人工核对，回执和状态在原话题可见',async t=>{
  const {host,current,ready,post,miss,offline,hostSent}=await fixture(t);
  miss();
  await post('run hang',{event:110});
  await waitFor(()=>current().bindings[0]?.relay?.state==='offline','模拟派活丢包');
  await ready();
  await waitFor(()=>offline().length===1 && hostSent.some(m=>m.text.includes('连接中断')),'原派活等待核对');
  assert.equal(host.claude.sessions.length,0);
  await post('status');
  await waitFor(()=>hostSent.some(m=>m.text.includes('待主机核对 1 项')),'收到待核对数');
  assert.ok(hostSent.every(m=>m.message_thread_id===33));
  await post('status',{topic:34});
  await waitFor(()=>hostSent.some(m=>m.message_thread_id===34),'其他话题回查');
  assert.doesNotMatch(hostSent.at(-1)!.text,/待主机核对/);
});

it('收件机 · 地址及令牌校验、配置幂等、恢复直连时不再自动访问原收件机',async t=>{
  const {host,params,binding,edit,rule,current,post,offline}=await fixture(t);
  assert.equal((await host.call('im.save',params)).binding.revision,binding.revision);
  await assert.rejects(host.call('im.save',{...params,relay:{...params.relay,token:'R'.repeat(42)}}),{code:'conflict'});
  for (const url of ['file:///tmp/receiver','https://host/path','https://u:p@host','https://host?token','https://host/#fragment']) {
    await assert.rejects(host.call('im.save',{...params,commandId:randomUUID(),edit,relay:{token,url}}),{code:'invalid_params'});
  }
  await assert.rejects(host.call('im.save',{...params,commandId:randomUUID(),edit,relay:{...params.relay,token:'abc'}}),{code:'invalid_params'});
  const direct=await host.call('im.save',{commandId:randomUUID(),edit,binding:rule,relay:null});
  assert.equal(direct.binding.relay,undefined);
  await host.restart();
  assert.equal(current().bindings[0]!.relay,undefined);
  const target=(await host.app.listen(0)).url+binding.callbackPath;
  assert.equal(await post('run hang',{target}),200);
  await waitFor(()=>host.claude.sessions.length===1,'直连恢复');
  assert.deepEqual(offline(),[]);
});

it('收件机 · 待核对时启用隐私后，即使再关闭也不会把这项任务的原文、任务号或审批按钮发回平台',async t=>{
  const {host,edit,post,start,stop,offline,hostSent}=await fixture(t);
  await stop();
  await post('run ask-permission');
  await start();
  await waitFor(()=>offline().length===1,'启动前核对');
  await host.call('settings.update',{patch:{notifications:{privacyMode:true}}});
  await host.call('settings.update',{patch:{notifications:{privacyMode:false}}});
  await host.call('im.resolveOffline',{...edit,inputId:offline()[0]!.id,decision:'start'});
  await waitFor(()=>hostSent.length>=2,'收到通用开工与待办通知');
  assert.deepEqual(host.claude.sessions[0]?.received,['write:ask-permission']);
  assert.doesNotMatch(JSON.stringify(hostSent),/R-[A-F0-9]{10}|ask-permission|npm test|reply_markup|approval:/);
  assert.equal(host.app.ctx.bots.repo.db.prepare('SELECT count(*) AS n FROM im_choices').get()?.n,0);
});

it('收件机 · 本机保存前拒绝误把平台密钥填作收件令牌，不发起连接或替换已有绑定',async t=>{
  const {host,edit,rule,binding,url}=await fixture(t);
  const shared='test-password-with-sufficient-length-000001';
  await assert.rejects(host.call('im.save',{binding:rule,commandId:randomUUID(),edit,
    credentials:{...credentials,secret:shared},relay:{url,token:shared}}),{code:'invalid_params'});
  assert.equal(host.app.ctx.bots.repo.find(binding.id)?.revision,binding.revision);
  await assert.rejects(host.call('im.save',{binding:{...rule,name:'重复令牌'},commandId:randomUUID(),
    credentials,relay:{url,token}}),{code:'invalid_params'});
});

it('收件机 · 主机到期清理触发前，刚满 24 小时的旧项已不计入状态或接收上限',async t=>{
  const {host,post,miss,binding,hostSent}=await fixture(t);
  const db=host.app.ctx.bots.repo.db;
  await post('status');
  await waitFor(()=>hostSent.length===1,'首个回查');
  const stamp=host.app.orchestrator.now();
  t.mock.method(host.app.orchestrator,'now',()=>stamp);
  const sql=db.prepare(`INSERT INTO im_inputs(id,binding,revision,event,actor,chat,action,content,state,at)
    SELECT ?,binding,revision,?,actor,chat,'run',?,'held',? FROM im_inputs WHERE action='status' LIMIT 1`);
  host.app.orchestrator.store.db.transaction(()=>{
    for (let i=0;i<100;i++) sql.run('old'+i,'event'+i,JSON.stringify({type:'run',prompt:'expire'}),stamp-DAY);
  });
  await post('status');
  await waitFor(()=>hostSent.length===2,'过期时再回查');
  assert.doesNotMatch(hostSent[1]!.text,/待主机核对/);
  miss();
  await post('run fresh');
  await waitFor(()=>db.prepare("SELECT id FROM im_inputs WHERE binding=? AND state='held' AND at>?").get(
    binding.id,stamp-DAY)!==undefined,'现在的一项仍可同步');
  assert.equal(db.prepare("SELECT count(*) AS n FROM im_inputs WHERE state='held'").get()?.n,1);
});

it('收件机 · 前序派活已占满启动名额时确认被拒，原离线内容保留到可处理时',async t=>{
  const {host,stop,start,post,offline,edit}=await fixture(t);
  await stop();
  await post('run do-not-lose');
  await start();
  await waitFor(()=>offline().length===1,'首项待核对');
  const query={...edit,inputId:offline()[0]!.id};
  const db=host.app.ctx.bots.repo.db;
  const sql=db.prepare(`INSERT INTO im_inputs(id,binding,revision,event,actor,chat,action,content,state,at)
    SELECT ?,binding,revision,?,actor,chat,'run',content,'queued',at FROM im_inputs WHERE id=?`);
  for(let i=0;i<12;i++) sql.run('first-'+i,'earlier'+i,query.inputId);
  try {
    await assert.rejects(host.call('im.resolveOffline',{...query,decision:'start'}),{code:'conflict'});
    assert.equal((await host.call('im.inspectOffline',query)).prompt,'do-not-lose');
  } finally { db.prepare("DELETE FROM im_inputs WHERE id LIKE 'first-%'").run(); }
  await host.call('im.resolveOffline',{...query,decision:'start'});
  await waitFor(()=>!!host.claude.sessions[0]?.received.length,'有空位后启动');
  assert.deepEqual(host.claude.sessions[0]!.received,['write:do-not-lose']);
});
