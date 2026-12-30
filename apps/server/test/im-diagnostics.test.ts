/** FR-ORG-07/08/13。真实本机入口，所有平台响应由注入的传输提供。 */
import { it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readdirSync, unlinkSync } from 'node:fs';
import type { ImBinding, ImPlatform, ImRule } from '@marina/contracts';
import { hook, sample, simulatedDelivery } from '../src/im/platforms/loopback.test.fixture.ts';
import { readSignal } from '../src/im/signals.ts';
import { listenReceiver } from '../src/im/relay/transport.ts';
import { local } from './provider-fixture.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';

const secret='synthetic-verify';
const credentials={secret,botToken:'223:synthetic',botUsername:'@Test_Ruddan'};
const origin='https://example.org';
const me=()=>Response.json({ok:true,result:{is_bot:true,id:223,username:'test_ruddan',first_name:'PRIVATE'}});
const edit=(b:ImBinding)=>({id:b.id,expectedRevision:b.revision});

async function setup(t:TestContext,custom?:typeof fetch) {
  const calls:string[]=[];
  const actions={reject:false};
  let url='';
  const host=await jobHost(t,{imFetch:async(u,i)=>{
    calls.push(String(u));
    if (custom) return custom(u,i);
    if (String(u).endsWith('/getMe')) return me();
    if (String(u).endsWith('/getWebhookInfo')) return Response.json({ok:true,result:{url,last_error_message:'PRIVATE'}});
    if (String(u).endsWith('/sendMessage')) return Response.json({ok:!actions.reject});
    throw new Error('Unexpected IM request');
  }});
  const {url:base}=await host.app.listen(0);
  const rule:ImRule={platform:'telegram',environmentId:host.app.getStatus().environmentId,name:'sensitive bot',
    projectId:host.repo,driverId:'claude',chatIds:['120'],senderIds:['17'],approverIds:['25'],enabled:true,privacy:false,locale:'zh'};
  const {binding}=await host.call('im.save',{binding:rule,credentials,commandId:randomUUID()});
  url=origin+binding.callbackPath;
  const localReport=(b=binding)=>host.call('im.diagnose',{...edit(b),mode:'local'});
  const probe=()=>host.call('im.diagnose',{...edit(binding),mode:'platform',origin});
  const post=(update_id:number,text='ruddan help',id=17,chat=120,token=secret,address=base)=>
    fetch(address+binding.callbackPath,{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':token,'content-type':'application/json'},
      body:JSON.stringify({update_id,message:{from:{id},chat:{id:chat},text}})});
  const settled=()=>waitFor(()=>!host.app.ctx.bots.repo.list('').recent.some(r=>['working','queued'].includes(r.state)),'回复已处理');
  return {host,calls,actions,binding,localReport,probe,post,settled,rule};
}

it('接入自检仅允许本机，检查不发消息或派活，不能传入凭据、任意请求或失效配置',async t=>{
  const {host,localReport,calls,binding,probe}=await setup(t);
  const p={...edit(binding),mode:'platform'};
  for (const conn of [{...local,sessionId:'paired'},{...local,restrictToThread:'one'}]) {
    await assert.rejects(host.raw('im.diagnose',p,conn),{code:'permission_denied'});
  }
  for (const invalid of [{credentials},{mode:'post'},{mode:'local',origin},{origin:origin+'/callback'},
    {origin:'http://127.0.0.1:3000'},{origin:'https://me:secret@example.org'},{origin:origin+':12345'},{url:origin}]) {
    await assert.rejects(host.raw('im.diagnose',{...p,...invalid}),{code:'invalid_params'});
  }
  await assert.rejects(host.raw('im.diagnose',{...p,expectedRevision:randomUUID()}),{code:'conflict'});
  const first=await localReport();
  assert.deepEqual(first,{checkedAt:first.checkedAt,enabled:true,credentialsReady:true});
  assert.equal(calls.length,0);
  const report=await probe();
  assert.deepEqual(report.platform,{auth:'ok',registration:'match',warnings:[]});
  for (const value of [secret,credentials.botToken,'test_ruddan','PRIVATE',binding.name,binding.projectId,origin,binding.id]) {
    assert.ok(!JSON.stringify(report).includes(value));
  }
  assert.equal(calls.length,2);
  assert.equal(host.app.ctx.bots.repo.list('').recent.length,0);
  assert.equal(host.claude.sessions.length,0);
});

it('真实 HTTP 区分验签、会话、成员、命令、重复与帮助投递。别的成功回执不覆盖失败的帮助',async t=>{
  const {calls,post,localReport,host,actions,settled,binding}=await setup(t);
  const url='http://127.0.0.1:'+host.app.getStatus().port+binding.callbackPath;
  const bad=await fetch(url+'?x=1&x=2',{method:'POST'});
  assert.equal(bad.status,400);
  assert.equal(await bad.text(),'');
  assert.equal((await localReport()).incoming?.code,'proxy');
  const compressed=await fetch(url,{method:'POST',headers:{'content-encoding':'gzip'}});
  assert.equal(compressed.status,415);
  assert.equal((await localReport()).incoming?.code,'compressed');
  assert.equal((await post(1,'sensitive',17,120,'wrong')).status,401);
  assert.equal((await localReport()).incoming?.code,'bad-signature');
  await post(2,'ruddan run sensitive',17,999);
  assert.equal((await localReport()).incoming?.code,'chat');
  await post(3,'ruddan run sensitive',25);
  assert.equal((await localReport()).incoming?.code,'sender');
  await post(4,'ruddan approve sensitive');
  assert.equal((await localReport()).incoming?.code,'approver');
  await post(5,'sensitive');
  assert.equal((await localReport()).incoming?.code,'command');
  await post(6,'/ruddan@other_bot help');
  assert.equal((await localReport()).incoming?.code,'ignored');
  assert.equal(calls.length,0);
  actions.reject=true;
  await post(7);await settled();
  const failed=await localReport();
  assert.equal(failed.incoming?.code,'accepted');
  assert.equal(failed.lastHelp?.reply,'failed');
  actions.reject=false;
  await post(8,'ruddan status');await settled();
  await post(8,'ruddan status');
  const latest=await localReport();
  assert.equal(latest.incoming?.code,'duplicate');
  assert.equal(latest.lastHelp?.reply,'failed');
  assert.equal(latest.latestDelivery?.state,'sent');
  assert.equal(calls.length,2);
  await post(9,'/ruddan@test_ruddan help');await settled();
  assert.equal((await localReport()).lastHelp?.reply,'sent');
  assert.equal(host.claude.sessions.length,0);
  await host.restart();
  const restarted=await localReport();
  assert.equal(restarted.incoming,undefined);
  assert.equal(restarted.lastHelp?.reply,'sent');
  assert.ok(!JSON.stringify(restarted).includes('sensitive'));
});

it('平台检查只开一条，暂停时中止，不沿用旧证据，凭据已移除不再出站',async t=>{
  let interrupted=false;
  const {host,binding,rule,localReport,calls,probe,post}=await setup(t,async(_u,init)=>{
    init!.signal!.addEventListener('abort',()=>{interrupted=true;});
    return new Promise<Response>(()=>{});
  });
  await post(100,'普通消息');
  const both=[probe(),probe()].map(p=>assert.rejects(p,{code:'conflict'}));
  await waitFor(()=>calls.length>0,'开始平台检查');
  const paused=await host.call('im.save',{binding:{...rule,enabled:false},commandId:randomUUID(),edit:edit(binding)});
  await Promise.all(both);
  assert.equal(interrupted,true);
  const report=await localReport(paused.binding);
  assert.equal(report.enabled,false);
  assert.equal(report.incoming,undefined);
  await assert.rejects(host.call('im.diagnose',{...edit(paused.binding),mode:'platform'}),{code:'conflict'});
  const dir=join(host.dir,'host','im-credentials');
  unlinkSync(join(dir,readdirSync(dir)[0]!));
  assert.equal((await localReport(paused.binding)).credentialsReady,false);
  assert.equal(calls.length,1);
});

it('同版本收件机透传无个人信息的回调结果，真实帮助回执以执行主机为准',async t=>{
  let service:Awaited<ReturnType<typeof listenReceiver>>|undefined;
  const {host,post,rule,binding,localReport}=await setup(t,async(input,init)=>{
    const url=new URL(String(input));
    if (service && url.origin===service.url) return fetch(input,init);
    assert.equal(url.hostname,'api.telegram.org');
    return Response.json({ok:true});
  });
  const token=randomUUID();
  service=await listenReceiver({database:':memory:',waitMs:600,bindings:[{id:binding.id,token,credentials:{platform:'telegram',...credentials}}],
    fetch:async()=>Response.json({ok:true})});
  t.after(()=>service?.close());
  const {binding:linked}=await host.call('im.save',{edit:edit(binding),binding:rule,relay:{url:service.url,token},commandId:randomUUID()});
  const latest=()=>localReport(linked);
  const observed=async(predicate:(value:Awaited<ReturnType<typeof latest>>)=>boolean)=>{
    const until=Date.now()+5_000;
    do {
      if (predicate(await latest())) return true;
      await new Promise<void>(resolve=>setTimeout(resolve,20));
    } while (Date.now()<until);
    return false;
  };
  await waitFor(()=>host.app.ctx.bots.repo.list('').bindings[0]?.relay?.state==='online','收件机就绪');
  assert.equal((await latest()).receiverSignals,true);
  assert.equal((await post(111,'ruddan help')).status,404);
  assert.equal((await latest()).incoming?.code,'wrongRoute');
  assert.equal((await post(1,'ruddan help',17,120,'no',service.url)).status,401);
  assert.ok(await observed(v=>v.incoming?.code==='bad-signature'),'同步验签失败');
  await post(2,'ruddan help',25,120,secret,service.url);
  assert.ok(await observed(v=>v.incoming?.code==='sender'),'同步成员未授权');
  await post(3,'ruddan help',17,120,secret,service.url);
  assert.ok(await observed(v=>v.lastHelp?.reply==='sent'),'帮助回复已受理');
  assert.equal((await latest()).incoming?.code,'accepted');
  assert.equal(host.claude.sessions.length,0);
});

it('忽略过期、未来和未知回调分类，移除附带字段',()=>{
  const now=Date.now();
  for (const signal of [{code:'accepted',at:now-900000},{code:'accepted',at:now+31000},{code:'sensitive',at:now},'x',null]) {
    assert.equal(readSignal(signal,now),undefined);
  }
  assert.deepEqual(readSignal({code:'chat',at:now,hidden:'sensitive'},now),{code:'chat',at:now});
});

it('六家接入 · 身份检查、原始回调、验签、命令、对应平台回执分别核对，不触发智能体',async t=>{
  const {imFetch,notifications}=simulatedDelivery();
  let callback='';
  const host=await jobHost(t,{imFetch:async(input,init)=>{
    switch(new URL(String(input)).pathname) {
      case '/bot321:synthetic/getMe': return Response.json({ok:true,result:{id:321,is_bot:true,username:'rd_test_bot'}});
      case '/bot321:synthetic/getWebhookInfo': return Response.json({ok:true,result:{url:callback}});
      case '/api/v10/applications/@me': return Response.json({id:'111',verify_key:sample.discord.credentials.publicKey,interactions_endpoint_url:callback});
      case '/api/auth.test': return Response.json({ok:true,bot_id:'B100',user_id:'U100'});
    }
    return imFetch(input,init);
  }});
  const {url}=await host.app.listen(0);
  assert.equal(new URL(url).hostname,'127.0.0.1');
  for (const platform of Object.keys(sample) as ImPlatform[]) {
    await t.test(platform,async()=>{
      const bot=sample[platform];
      const {binding}=await host.call('im.save',{credentials:bot.credentials,commandId:randomUUID(),binding:{
        name:'Diagnostic '+platform,platform,environmentId:host.app.getStatus().environmentId,driverId:'claude',
        projectId:host.repo,enabled:true,locale:'zh',privacy:false,senderIds:['33'],chatIds:[bot.chat],approverIds:[],
      }});
      callback=origin+binding.callbackPath;
      const before=notifications.length;
      const checksUrl=platform==='telegram'||platform==='discord';
      const localInfo=()=>host.call('im.diagnose',{mode:'local',...edit(binding)});
      const result=await host.call('im.diagnose',{...edit(binding),mode:'platform',...(checksUrl?{origin}:{})});
      assert.deepEqual(result.platform,{auth:'ok',registration:checksUrl?'match':'manual',warnings:[]});
      assert.equal(notifications.length,before);
      assert.equal(result.lastHelp,undefined);
      const packet=hook(platform,'82970','33',undefined,undefined,true);
      const endpoint=url+binding.callbackPath+(packet.query?'?'+packet.query.toString():'');
      const headers={'content-type':'application/json',...packet.headers};
      for (let i=0;i<2;i++) {
        const response=await fetch(endpoint,{method:'POST',redirect:'error',headers,body:packet.body});
        assert.equal(response.status,200);
        await response.text();
        assert.equal((await localInfo()).incoming?.code,i?'duplicate':'accepted');
      }
      await waitFor(()=>!host.app.ctx.bots.repo.list('').recent.some(row=>['queued','working'].includes(row.state)),'等待帮助回执');
      const report=await localInfo();
      assert.equal(report.lastHelp?.input,'replied');
      assert.equal(report.lastHelp?.reply,'sent');
      assert.equal(notifications.length,before+1);
      assert.equal(host.claude.sessions.length,0);
      assert.equal(host.app.orchestrator.listThreads().length,0);
    });
  }
});

it('短轮询交接延迟时显示未转交，收件机自己的帮助回复不能当成主机收到',async t=>{
  let service:Awaited<ReturnType<typeof listenReceiver>>|undefined;
  let resume!:()=>void;
  const ready=new Promise<void>(resolve=>{resume=resolve;});
  let waiting=false;
  const {host,post,rule,binding,localReport,calls}=await setup(t,async(input,init)=>{
    const url=new URL(String(input));
    if (service && url.origin===service.url) {
      const body=JSON.parse(String(init?.body));
      if (body.hello===false && !waiting) {waiting=true;await ready;}
      return fetch(input,init);
    }
    return Response.json({ok:true});
  });
  const token=randomUUID();
  let offlineHelp=0;
  service=await listenReceiver({database:':memory:',waitMs:50,bindings:[{id:binding.id,token,credentials:{platform:'telegram',...credentials}}],
    fetch:async()=>{offlineHelp++;return Response.json({ok:true});}});
  t.after(async()=>{resume();await service?.close();});
  const linked=await host.call('im.save',{edit:edit(binding),binding:rule,relay:{url:service.url,token},commandId:randomUUID()});
  await waitFor(()=>waiting,'收件机长轮询暂未到达');
  try {
    await post(1,'ruddan help',17,120,secret,service.url);
    await waitFor(()=>offlineHelp===1,'仅在收件机响应');
    assert.equal((await localReport(linked.binding)).lastHelp,undefined);
  } finally {resume();}
  await waitFor(()=>host.app.ctx.bots.diagnostics.signals.last(binding.id,linked.binding.revision,Date.now())===undefined &&
    calls.filter(url=>url.includes('im-receiver')).length>=4,'完成下一轮交接');
  const result=await localReport(linked.binding);
  assert.equal(result.incoming?.code,'offline');
  assert.equal(result.lastHelp,undefined);
  assert.equal(result.latestDelivery,undefined);
  assert.equal(host.claude.sessions.length,0);
});
