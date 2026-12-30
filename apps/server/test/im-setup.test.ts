/** 可在当前直连仍工作的情况下试收。仅访问两台回环服务，所有平台出口均为内存响应。 */
import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { it, type TestContext } from 'node:test';
import type { ImRule } from '@marina/contracts';
import { listenReceiver } from '../src/im/relay/transport.ts';
import { FakeSession } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';
import { local } from './provider-fixture.ts';

const credentials={secret:'fake_header_9876',botToken:'85673:fake_bot',botUsername:'mock_setup_bot'};
async function setup(t:TestContext) {
  const token=randomBytes(32).toString('base64url');
  let url='',offset=0;
  const packets:RequestInit[]=[];
  let before:((packet:RequestInit)=>Promise<Response|void>)|undefined;
  const imFetch:typeof fetch=async(input,init)=>{
    const dest=new URL(String(input));
    if (dest.hostname==='api.telegram.org') return Response.json({ok:true});
    if (dest.origin!==url) throw new Error('拒绝外网请求');
    packets.push(init!);
    return (await before?.(init!))??fetch(input,init);
  };
  const f=await jobHost(t,{imFetch},[],['claude']);
  const {instance}=await f.call('provider.saveInstance',{config:{
    label:'收件机测试',driverId:'claude',program:process.execPath,dataDir:null,
    args:[],env:{MARINA_GROUP:'offline-assignee'},maxConcurrentTurns:1,
  }});
  const rule:ImRule={name:'临时测试',platform:'telegram',projectId:f.repo,environmentId:f.app.getStatus().environmentId,
    providerInstanceId:instance.id,driverId:'claude',model:'claude-opus-5-5',effort:'max',chatIds:['-32'],
    senderIds:['21'],approverIds:['21'],enabled:true,privacy:false,locale:'zh'};
  const {binding}=await f.call('im.save',{commandId:randomUUID(),binding:rule,credentials});
  const edit={id:binding.id,expectedRevision:binding.revision};
  const server=await listenReceiver({bindings:[{id:binding.id,token,credentials:{platform:'telegram',...credentials}}],
    database:':memory:',now:()=>Date.now()+offset,fetch:imFetch});
  url=server.url;
  t.after(()=>server.close());
  const relay={url,token};
  const check=()=>f.call('im.setupReceiver',{...edit,action:'check',relay});
  const connect=()=>f.call('im.setupReceiver',{...edit,action:'connect',relay,commandId:randomUUID()});
  const current=()=>f.app.ctx.bots.repo.list('');
  const ready=()=>waitFor(()=>current().bindings[0]?.relay?.state==='online','主机与收件机同步');
  const incoming=(text:string,n=10)=>({method:'POST' as const,headers:{'x-telegram-bot-api-secret-token':credentials.secret},
    body:Buffer.from(JSON.stringify({update_id:n,message:{message_id:n,chat:{id:-32,type:'supergroup'},from:{id:21},text:'ruddan run '+text}}))});
  const post=async(text:string)=>{
    const response=await fetch(url+binding.callbackPath,incoming(text));
    await response.text();
    return response.status;
  };
  return {f,edit,rule,binding,current,check,connect,post,ready,incoming,relay,packets,
    intercept:(value:typeof before)=>{before=value;},clock:(ms:number)=>{offset=ms;}};
}

it('快速接入 · 检查只核对端点，不传令牌、平台凭据、任务和权限，确认前不能代收',async t=>{
  const {f,check,current,packets,post,relay,binding}=await setup(t);
  assert.deepEqual(await check(),{status:'ready'});
  assert.equal(packets.length,2);
  const p=packets[0]!;
  assert.equal(p.method,'POST');
  assert.equal(p.redirect,'error');
  assert.equal(p.credentials,'omit');
  assert.equal(p.body,undefined);
  const raw=JSON.stringify([Object.fromEntries(new Headers(p.headers)),current()]);
  for (const key of [relay.token,...Object.values(credentials)]) assert.equal(raw.includes(key),false);
  assert.equal(binding.receiverOptional,true);
  assert.deepEqual(current().bindings[0],binding);
  assert.equal(await post('未授权不收'),503);
  assert.equal(f.claude.sessions.length,0);
});

it('快速接入 · 配对管理端也不能测试，错误接入码、时钟偏差、代理与假 204 不影响原直连',async t=>{
  const {f,edit,relay,current,check,connect,packets,clock,binding,intercept,incoming}=await setup(t);
  const params={...edit,action:'check' as const,relay};
  await assert.rejects(f.call('im.setupReceiver',params,{...local,sessionId:'paired'}),{code:'permission_denied'});
  await assert.rejects(f.call('im.setupReceiver',{...params,relay:{...relay,url:relay.url+'/other'}}),{code:'invalid_params'});
  assert.equal(packets.length,0);
  assert.equal((await f.call('im.setupReceiver',{...params,relay:{...relay,token:'a'.repeat(43)}})).status,'identity');
  clock(-61_000);
  assert.equal((await connect()).status,'clock');
  clock(0);
  intercept(async()=>new Response(null,{status:204}));
  assert.equal((await check()).status,'route');
  intercept(async()=>{throw new Error('模拟离线');});
  assert.equal((await connect()).status,'unreachable');
  assert.deepEqual(current().bindings[0],binding);
  assert.equal(f.app.ctx.bots.receive(binding.id,incoming('仍然直连')).status,200);
  await waitFor(()=>f.claude.sessions[0]?.received.includes('write:仍然直连')===true,'原直连未受影响');
});

it('快速接入 · 正式切换重新核对，等待期间有任务不能停掉原任务',async t=>{
  const {f,check,connect,binding,incoming,intercept,current}=await setup(t);
  assert.equal((await check()).status,'ready');
  intercept(async()=>{
    intercept(undefined);
    assert.equal(f.app.ctx.bots.receive(binding.id,incoming('ask-permission')).status,200);
    await waitFor(()=>current().bindings[0]?.activeJobs===1,'直连任务已接收');
  });
  assert.equal((await connect()).status,'busy');
  assert.equal(current().bindings[0]?.revision,binding.revision);
  assert.equal(current().bindings[0]?.activeJobs,1);
  assert.equal(current().bindings[0]?.relay,undefined);
});

it('快速接入 · 核对过程中另一窗口已改设置，过期请求不能接管，凭据不一致时拒绝切换',async t=>{
  const {f,edit,connect,rule,current,intercept,relay}=await setup(t);
  intercept(async()=>{
    intercept(undefined);
    await f.call('im.save',{edit,binding:{...rule,name:'新的设置'},credentials:{...credentials,secret:'another_fake_header'},commandId:randomUUID()});
  });
  await assert.rejects(connect(),{code:'conflict'});
  intercept(undefined);
  const saved=current().bindings[0]!;
  assert.equal(saved.name,'新的设置');
  const result=await f.call('im.setupReceiver',{...edit,action:'connect',expectedRevision:saved.revision,relay,commandId:randomUUID()});
  assert.equal(result.status,'credentials');
  assert.equal(current().bindings[0]?.relay,undefined);
});

it('快速接入 · 明确确认后主机完全停止，离线件只在核实后交原账号、模型与强度一次',async t=>{
  const {f,edit,rule,connect,ready,post,current,incoming}=await setup(t);
  const writes=t.mock.method(FakeSession.prototype,'write');
  assert.deepEqual(await connect(),{status:'saved'});
  await ready();
  const bot=current().bindings[0]!;
  assert.notEqual(bot.revision,edit.expectedRevision);
  for (const field of Object.keys(rule) as (keyof ImRule)[]) assert.deepEqual(bot[field],rule[field]);
  const version={id:bot.id,expectedRevision:bot.revision};
  assert.equal((await f.call('im.setupReceiver',{...version,action:'check'})).status,'ready');
  assert.equal(f.app.ctx.bots.receive(bot.id,incoming('不能旁路')).status,404);
  const old=f.app;
  await old.close();
  t.mock.method(old,'close',async()=>{});
  assert.equal(await post('恢复后核对'),200);
  assert.equal(await post('恢复后核对'),200);
  await f.restart();
  await ready();
  await waitFor(()=>current().offline?.length===1,'待处理离线件');
  assert.equal(writes.mock.callCount(),0);
  assert.equal(f.claude.sessions.length,0);
  const item={...version,inputId:current().offline![0]!.id};
  assert.equal((await f.call('im.inspectOffline',item)).prompt,'恢复后核对');
  await f.call('im.resolveOffline',{...item,decision:'start'});
  await assert.rejects(f.call('im.resolveOffline',{...item,decision:'start'}),{code:'conflict'});
  await waitFor(()=>writes.mock.callCount()===1,'人工确认后只启动一次');
  const session=f.claude.sessions[0]!;
  assert.equal(f.claude.sessions.length,1);
  assert.equal(session.input.env?.MARINA_GROUP,'offline-assignee');
  assert.equal(realpathSync(session.input.command[0]!),realpathSync(process.execPath));
  assert.equal(session.input.mode,'supervised');
  assert.equal(session.input.model,rule.model);
  assert.deepEqual(session.received,['write:恢复后核对']);
  assert.equal(writes.mock.calls[0]?.arguments[3],rule.effort);
});

it('快速接入 · 只转发了取件路径或漏掉企业微信 GET 时不得切断原直连',async t=>{
  let url='',block='POST';
  const seen:string[]=[];
  const f=await jobHost(t,{imFetch:async(input,init)=>{
    const dest=new URL(String(input));
    assert.equal(dest.origin,url);
    const kind=dest.pathname.startsWith('/api/im/')?String(init?.method):'poll';
    seen.push(kind);
    if(kind===block) return new Response(null,{status:404});
    return fetch(input,init);
  }});
  const keys={corpId:'local',agentId:'1',corpSecret:'fake',token:'qa_token',encodingAesKey:'z'.repeat(43)};
  const {binding}=await f.call('im.save',{credentials:keys,commandId:randomUUID(),binding:{name:'企业微信',
    platform:'wecom',environmentId:f.app.getStatus().environmentId,projectId:f.repo,driverId:'claude',
    chatIds:['local'],senderIds:['local'],approverIds:[],enabled:true,privacy:true,locale:'zh'}});
  const token=randomBytes(32).toString('base64url');
  const server=await listenReceiver({bindings:[{id:binding.id,token,credentials:{platform:'wecom',...keys}}],
    database:':memory:',fetch:async()=>{throw new Error('不可发出平台消息');}});
  t.after(()=>server.close());
  url=server.url;
  const check=()=>f.call('im.setupReceiver',{id:binding.id,expectedRevision:binding.revision,relay:{url,token},action:'check'});
  assert.equal((await check()).status,'callback');
  block='GET';
  assert.equal((await check()).status,'callbackGet');
  block='';
  assert.equal((await check()).status,'ready');
  assert.deepEqual(seen,['poll','POST','poll','POST','GET','poll','POST','GET']);
  assert.deepEqual((await f.call('im.list',{})).bindings,[binding]);
});
