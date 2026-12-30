/** 真实回环收件与本机 RPC。两个执行主机、两个临时项目，所有聊天平台请求均留在内存。 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import type { ImRule } from '@marina/contracts';
import { config, encrypted, envelope, signed } from '../../../packages/im-gateway/src/platforms/wecom.test.fixture.ts';
import { managedConfig, pendingBinding, saveSuggestions } from '../src/im/relay/local-config.ts';
import { manage } from '../src/im/relay/manage.ts';
import { listenReceiver } from '../src/im/relay/transport.ts';
import { askBinding } from '../src/im/relay/wizard.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';
import { local } from './provider-fixture.ts';

type Message = {text:string;chat_id:string;message_thread_id?:number;reply_markup?:{inline_keyboard:{callback_data:string}[][]}};

async function station(t:TestContext,options:{privacy?:boolean;second?:boolean}={}) {
  const dir=mkdtempSync(join(tmpdir(),'ruddan-managed-bots-'));
  const feedback:Message[]=[];
  const pauses:string[]=[];
  let refusing=false;
  let before:((url:URL)=>Promise<void>)|undefined;
  const servers=new Set<Awaited<ReturnType<typeof listenReceiver>>>();
  const routes=()=>managedConfig(dir).bindings;
  const postToPlatform=(input:Parameters<typeof fetch>[0],init:RequestInit|undefined,dest:Message[])=>{
    assert.equal(new URL(String(input)).host,'api.telegram.org');
    dest.push(JSON.parse(String(init?.body)));
    return Response.json({ok:!refusing});
  };
  const create=async (number:number)=>{
    const received:Message[]=[];
    const host=await jobHost(t,{imFetch:async (input,init)=>{
      const target=new URL(String(input));
      if (target.hostname==='127.0.0.1' && [...servers].some(s=>s.url===target.origin)) {
        if (new Headers(init?.headers).get('authorization')?.startsWith('Ruddan-Check ')) await before?.(target);
        const result=await fetch(input,init);
        if (result.status===204 && typeof init?.body==='string' && JSON.parse(init.body).pause) pauses.push(target.origin);
        return result;
      }
      if (target.hostname==='127.0.0.1') throw new Error('模拟收件机停止');
      return postToPlatform(input,init,received);
    }},[],['claude']);
    const {instance}=await host.call('provider.saveInstance',{config:{driverId:'claude',label:'个人实例 '+number,
      args:[],dataDir:null,program:process.execPath,env:{TEST_RECEIVER:'selected-'+number},maxConcurrentTurns:1}});
    const rule:ImRule={platform:'telegram',name:'临时机器人 '+number,driverId:'claude',providerInstanceId:instance.id,
      projectId:host.repo,environmentId:host.app.getStatus().environmentId,chatIds:['-23'],senderIds:['12','15'],approverIds:['27'],
      enabled:true,privacy:!!options.privacy,locale:'zh',model:'claude-opus-5-5',effort:'max'};
    const credentials={secret:'test_callback_'+number,botToken:number+':mock_token'};
    const {binding}=await host.call('im.save',{commandId:randomUUID(),credentials,binding:rule});
    const {id}=binding;
    const token=randomBytes(32).toString('base64url');
    const responses=['rd1.telegram.'+id+'.0.'+token,credentials.secret,credentials.botToken];
    const draft=await askBinding({show:()=>{},ask:async()=>{assert.ok(responses.length);return responses.shift()!;}},routes());
    const list=()=>host.app.ctx.bots.repo.list('');
    const ready=()=>waitFor(()=>list().bindings[0]?.relay?.state==='online','执行主机已连上收件机');
    const edit=()=>({id,expectedRevision:list().bindings[0]!.revision});
    const stop=async()=>{
      const app=host.app;
      await app.close();
      t.mock.method(app,'close',async()=>{});
    };
    const start=async()=>{await host.restart();await ready();};
    return {host,rule,draft,edit,ready,start,stop,received,list,credentials,token,id,binding};
  };
  const a=await create(301);
  const b=options.second ? await create(302) : undefined;
  t.after(async()=>{
    for (const s of servers) await s.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const agents=b ? [a,b] : [a];
  const writes=agents.map(({draft})=>pendingBinding(dir,47910,draft,()=>{}));
  const open=async (bindings:ReturnType<typeof routes>,port=0,first=false,database=join(dir,'queue.db'))=>{
    const server=await listenReceiver({bindings,database,waitMs:500,
      beforeRegister:first?id=>writes.forEach(write=>write(id)):undefined,
      fetch:async(input,init)=>postToPlatform(input,init,feedback)},port);
    servers.add(server);
    return server;
  };
  let server=await open(agents.map(x=>x.draft),0,true);
  const url=server.url;
  for (const x of agents) {
    const params={...x.edit(),relay:{url,token:x.token}};
    assert.deepEqual(await x.host.call('im.setupReceiver',{...params,action:'check'}),{status:'ready'});
    assert.equal(routes().some(route=>route.id===x.id),false);
    assert.deepEqual(await x.host.call('im.setupReceiver',{...params,action:'connect',commandId:randomUUID()}),{status:'saved'});
    await x.ready();
    assert.equal(routes().some(route=>route.id===x.id),true);
  }
  const reload=async()=>{
    await server.close();
    servers.delete(server);
    server=await open(routes(),Number(new URL(url).port));
  };
  let seq=100;
  const post=async(cmd:string,opts:{topic?:number;actor?:number;event?:number;card?:boolean;target?:string}={})=>{
    const n=opts.event??seq++;
    const message={message_id:n,chat:{id:-23,type:'supergroup'},is_topic_message:true,message_thread_id:opts.topic??34};
    const from={id:opts.actor??12};
    const payload=opts.card?{callback_query:{id:'choice-'+n,data:cmd,from,message:{...message,from:{id:301}}}}:
      {message:{...message,from,text:'ruddan '+cmd}};
    const response=await fetch((opts.target??url)+a.binding.callbackPath,{method:'POST',headers:{
      'x-telegram-bot-api-secret-token':a.credentials.secret,connection:'close',
    },body:JSON.stringify({update_id:n,...payload})});
    await response.text();
    return response.status;
  };
  const pending=()=>a.list().offline??[];
  const review=async()=>{
    await a.start();
    await waitFor(()=>pending().length===1,'恢复后只有一条任务待核对');
    return {...a.edit(),inputId:pending()[0]!.id};
  };
  const stopReceiver=async (s=server)=>{await s.close();servers.delete(s);};
  const candidate=async()=>{
    const token=randomBytes(32).toString('base64url');
    const receiver=await open([{...a.draft,token}],0,false,':memory:');
    const relay={url:receiver.url,token};
    const edit=a.edit();
    const check=()=>a.host.call('im.setupReceiver',{...edit,action:'checkMove',relay});
    const move=(sourceDisabled=false)=>a.host.call('im.setupReceiver',{...edit,action:'move',relay,sourceDisabled,commandId:randomUUID()});
    return {relay,receiver,check,move};
  };
  return {a,b,feedback,open,post,review,reload,routes,dir,pending,url,pauses,stopReceiver,candidate,
    intercept:(fn:typeof before)=>{before=fn;},refuse:(v:boolean)=>{refusing=v;}};
}

it('配置两个机器人并选择离线备选，原话题撤回一项，另一项只由原主机确认、审批与回报',async t=>{
  const {a,b,feedback,post,review,reload,routes,dir,pending}=await station(t,{second:true});
  assert.ok(b);
  const bots=routes();
  const number=(id:string)=>String(1+bots.findIndex(x=>x.id===id));
  const answers=['2',number(a.id),number(b.id),'备用开发机','1'];
  const change=await manage({ask:async()=>{assert.ok(answers.length);return answers.shift()!;},show:()=>{}},bots);
  assert.equal(typeof change,'object');
  if (typeof change!=='object') assert.fail('没有保存备选');
  saveSuggestions(dir,bots,change);
  await a.stop();
  await b.stop();
  await reload();
  await b.start();
  assert.equal(await post('run withdrawn-body'),200);
  await waitFor(()=>feedback.length===1,'收到离线回执');
  assert.match(feedback[0]!.text,/备用开发机/);
  const code=feedback[0]!.text.match(/Q-[A-F0-9]{16}/)?.[0];
  assert.ok(code);
  await post('cancel '+code,{topic:35});
  await post('cancel '+code);
  assert.match(feedback[1]!.text,/无法确认/);
  assert.match(feedback[2]!.text,/已在同步前撤回/);
  await post('run ask-permission',{event:200});
  await post('run ask-permission',{event:200});
  assert.equal(feedback.length,4);
  const item=await review();
  await post('status');
  await waitFor(()=>a.received.some(m=>m.text.includes('待主机核对 1 项')),'在原话题可查');
  assert.equal(a.host.claude.sessions.length,0);
  assert.deepEqual(await a.host.call('im.inspectOffline',item),{actor:'12',chatId:'-23',topicId:'34',prompt:'ask-permission'});
  await a.host.call('im.resolveOffline',{...item,decision:'start'});
  await assert.rejects(a.host.call('im.resolveOffline',{...item,decision:'discard'}),{code:'conflict'});
  await waitFor(()=>a.received.some(m=>!!m.reply_markup),'原话题出现审批卡');
  const allow=a.received.find(m=>m.reply_markup)?.reply_markup?.inline_keyboard[0]?.[0]?.callback_data;
  assert.ok(allow);
  await post(allow,{actor:27,event:201,card:true});
  await post(allow,{actor:27,event:201,card:true});
  const session=a.host.claude.sessions[0]!;
  await waitFor(()=>session.received.length===2,'人工审批送达');
  assert.deepEqual(session.received,['write:ask-permission','respond:req-1-1:allow']);
  assert.equal(session.input.env?.TEST_RECEIVER,'selected-301');
  assert.equal(session.input.model,a.rule.model);
  assert.equal(session.input.mode,'supervised');
  session.finishTurn();
  await waitFor(()=>a.received.some(m=>m.text.includes('执行已结束')),'原话题收到结束回执');
  await a.start();
  await post('run ask-permission',{event:200});
  await post(allow,{actor:27,event:201,card:true});
  await post('status');
  await waitFor(()=>a.received.at(-1)?.text.includes('你在本会话')===true,'重启后查到原任务');
  assert.equal(a.received.filter(m=>m.text.includes('执行已结束')).length,1);
  assert.equal(a.received.filter(m=>m.reply_markup).length,1);
  assert.equal(a.received.every(m=>String(m.chat_id)==='-23' && m.message_thread_id===34),true);
  assert.doesNotMatch(JSON.stringify([a.received,feedback]),/ask-permission|withdrawn-body|selected-301|mock_token/);
  assert.equal(a.host.claude.sessions.length,1);
  assert.equal(pending().length,0);
  assert.equal(b.host.claude.sessions.length,0);
  assert.deepEqual(b.list().recent,[]);
  assert.deepEqual(b.received,[]);
});

it('同步后两窗口同时丢弃，同步前的撤回码作废，原话题只收到一条未启动回执',async t=>{
  const {a,post,review,pending,feedback}=await station(t);
  await a.stop();
  await post('run private-body');
  const code=feedback[0]!.text.match(/Q-[A-F0-9]{16}/)?.[0];
  assert.ok(code);
  const item=await review();
  await post('cancel '+code);
  assert.match(feedback[1]!.text,/无法确认/);
  assert.equal(pending().length,1);
  const click=()=>a.host.call('im.resolveOffline',{...item,decision:'discard'});
  const results=await Promise.allSettled([click(),click()]);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(results.filter(x=>x.status==='rejected').length,1);
  assert.equal(pending().length,0);
  await assert.rejects(a.host.call('im.resolveOffline',{...item,decision:'start'}),{code:'conflict'});
  await post('status');
  await waitFor(()=>a.received.some(m=>m.text.includes('没有可查询的任务')),'发送者查询');
  const receipts=a.received.filter(m=>m.text.includes('丢弃'));
  assert.equal(receipts.length,1);
  assert.equal(receipts[0]!.message_thread_id,34);
  assert.match(receipts[0]!.text,/未启动/);
  assert.doesNotMatch(JSON.stringify(a.received),/private-body|Q-|R-|selected-301|备用/);
  await a.start();
  assert.equal(a.host.claude.sessions.length,0);
  assert.equal(a.received.length,2);
});

it('换绑另一台收件机后终止旧授权，旧确认和重复事件不能在新来源启动，停用也不发人工丢弃回执',async t=>{
  const {a,post,review,pending,open,pauses,url}=await station(t);
  await a.stop();
  await post('run from-old-receiver',{event:501});
  const old=await review();
  const token=randomBytes(32).toString('base64url');
  const target=(await open([{...a.draft,token}],0,false,':memory:')).url;
  const update={commandId:randomUUID(),binding:a.rule,edit:a.edit(),relay:{url:target,token}};
  await assert.rejects(a.host.call('im.save',update),{code:'invalid_params'});
  assert.equal(a.list().bindings[0]!.relay?.url,url);
  assert.equal(pending().length,1);
  await a.host.call('im.resolveOffline',{...old,decision:'discard'});
  await waitFor(()=>a.list().recent.some(x=>x.direction==='out'&&x.state==='sent'),'旧任务已核实');
  const {binding}=await a.host.call('im.save',update);
  assert.equal(binding.relay?.url,target);
  await a.ready();
  await waitFor(()=>pauses.includes(url),'原收件机确认停用');
  assert.equal((await a.host.call('im.save',update)).binding.revision,binding.revision);
  assert.equal(pending().length,0);
  for (const decision of ['start','discard'] as const) {
    await assert.rejects(a.host.call('im.resolveOffline',{...old,decision}),{code:'conflict'});
  }
  assert.equal(await post('run previous-route'),503);
  assert.equal(await post('run from-old-receiver',{target,event:501}),200);
  await a.stop();
  assert.equal(await post('run new-route',{target}),200);
  const current=await review();
  assert.equal((await a.host.call('im.inspectOffline',current)).prompt,'new-route');
  await a.host.call('im.save',{binding:{...a.rule,enabled:false},commandId:randomUUID(),edit:a.edit()});
  await waitFor(()=>pauses.includes(target),'新来源也已停用');
  await assert.rejects(a.host.call('im.resolveOffline',{...current,decision:'discard'}),{code:'conflict'});
  assert.equal(pending().length,0);
  assert.equal(a.received.length,1,'只回复原先已人工丢弃的任务');
  assert.equal(a.host.claude.sessions.length,0);
});

it('隐私开启时只回复通用结论，投递失败后重启不重发，手动重发不恢复任务',async t=>{
  const {a,post,review,pending,refuse,feedback}=await station(t,{privacy:true});
  await a.stop();
  await post('run never-send-this-body',{topic:67});
  const item=await review();
  refuse(true);
  await a.host.call('im.resolveOffline',{...item,decision:'discard'});
  const status=()=>a.list().recent.find(m=>m.direction==='out'&&m.action==='reply');
  await waitFor(()=>!!status()?.canRetry,'可单独重发回执');
  const retry={...a.edit(),deliveryId:status()!.id};
  await a.start();
  refuse(false);
  assert.equal(a.received.length,1);
  await a.host.call('im.retry',retry);
  await waitFor(()=>status()?.state==='sent','已向原话题重发');
  await assert.rejects(a.host.call('im.retry',retry),{code:'conflict'});
  assert.equal(a.received.length,2);
  assert.equal(a.received[0]!.text,a.received[1]!.text);
  assert.equal(a.received[1]!.message_thread_id,67);
  assert.match(a.received[1]!.text,/丢弃.*未启动/);
  assert.doesNotMatch(JSON.stringify([...a.received,...feedback]),/never-send-this-body|Q-|R-|个人实例|备用|callback_data/);
  assert.equal(pending().length,0);
  assert.equal(a.host.claude.sessions.length,0);
});

it('无法保存回执时保留待核对任务，恢复写入后可明确处理一次',async t=>{
  const {a,post,review,pending}=await station(t);
  await a.stop();
  await post('run keep-on-failure');
  const item=await review();
  const db=a.host.app.ctx.bots.repo.db;
  db.exec("CREATE TEMP TRIGGER fail_output BEFORE INSERT ON im_outputs BEGIN SELECT RAISE(ABORT,'mock disk failure'); END;");
  const discard=()=>a.host.call('im.resolveOffline',{...item,decision:'discard'});
  await assert.rejects(discard());
  assert.equal(pending().length,1);
  assert.equal((await a.host.call('im.inspectOffline',item)).prompt,'keep-on-failure');
  db.exec('DROP TRIGGER fail_output');
  await discard();
  await waitFor(()=>a.received.length===1,'磁盘恢复后收到回执');
  assert.equal(pending().length,0);
  assert.equal(a.host.claude.sessions.length,0);
});

it('手填新令牌有误时原连接照常接收；向导核对失败、取消、配对端请求和旧地址均不换绑',async t=>{
  const {a,post,url,pauses,candidate}=await station(t);
  const {relay,check,move}=await candidate();
  const edit=a.edit();
  const wrong={...relay,token:randomBytes(32).toString('base64url')};
  await assert.rejects(a.host.call('im.save',{commandId:randomUUID(),edit,binding:a.rule,relay:wrong}),{code:'invalid_params'});
  const validate=(config:typeof relay)=>a.host.call('im.setupReceiver',{...edit,action:'checkMove',relay:config});
  assert.equal((await validate(wrong)).status,'identity');
  assert.equal((await validate({...relay,url})).status,'useNewCode');
  assert.equal((await validate({...relay,token:a.token})).status,'useNewCode');
  await assert.rejects(a.host.call('im.setupReceiver',{...edit,action:'move',relay,commandId:randomUUID(),sourceDisabled:true},
    {...local,sessionId:'paired'}),{code:'permission_denied'});
  assert.equal((await check()).status,'ready');
  assert.deepEqual(a.edit(),edit);
  assert.equal(await post('run new-unconfirmed',{target:relay.url}),503);
  assert.equal(await post('run hang'),200);
  await waitFor(()=>a.host.claude.sessions.length===1,'原机继续处理');
  assert.equal((await move()).status,'busy');
  assert.deepEqual(pauses,[]);
  assert.equal(a.list().bindings[0]!.relay?.url,url);
});

it('向导换机需要复查新端点，另一窗口的旧确认不再有效，原回调停用后新机可离线收件',async t=>{
  const {a,post,url,pauses,candidate,review}=await station(t);
  const {relay,check,move}=await candidate();
  assert.equal((await check()).status,'ready');
  assert.equal(pauses.length,0);
  assert.equal((await move()).status,'saved');
  await a.ready();
  await waitFor(()=>pauses.includes(url),'确认原回调已停用');
  await assert.rejects(move(),{code:'conflict'});
  assert.equal(await post('run old-route'),503);
  await a.stop();
  assert.equal(await post('run new-route',{target:relay.url}),200);
  const item=await review();
  assert.equal((await a.host.call('im.inspectOffline',item)).prompt,'new-route');
  assert.equal(a.host.claude.sessions.length,0);
  await a.host.call('im.resolveOffline',{...item,decision:'start'});
  await waitFor(()=>a.host.claude.sessions.length===1,'本人核准后才启动');
  assert.deepEqual(a.host.claude.sessions[0]!.received,['write:new-route']);
});

it('检查通过后新机断开、正在收件或其他窗口暂停，均不凭旧检查结果接管',async t=>{
  const {a,post,url,pauses,candidate,stopReceiver,intercept}=await station(t);
  const first=await candidate();
  assert.equal((await first.check()).status,'ready');
  await stopReceiver(first.receiver);
  assert.equal((await first.move()).status,'unreachable');
  const next=await candidate();
  assert.equal((await next.check()).status,'ready');
  intercept(async target=>{
    assert.equal(target.origin,next.relay.url);
    intercept(undefined);
    await post('run ask-permission');
    await waitFor(()=>a.list().bindings[0]?.activeJobs===1,'到达的任务需要审批');
  });
  assert.equal((await next.move()).status,'busy');
  assert.equal(a.list().bindings[0]?.relay?.url,url);
  assert.deepEqual(pauses,[]);
  await a.host.call('im.save',{edit:a.edit(),binding:{...a.rule,enabled:false},commandId:randomUUID()});
  await assert.rejects(next.move(),{code:'conflict'});
});

it('原机不可达，须显式核对旧回调与队列才能恢复，旧机的离线正文不转移',async t=>{
  const {a,post,url,pauses,candidate,stopReceiver,pending}=await station(t);
  const {relay,check,move}=await candidate();
  await a.stop();
  await post('run never-transfer');
  await stopReceiver();
  await a.host.restart();
  await waitFor(()=>a.list().bindings[0]?.relay?.state==='offline','原机不可达');
  assert.equal((await check()).status,'sourceUnavailable');
  assert.equal((await move()).status,'sourceUnavailable');
  assert.equal(a.list().bindings[0]?.relay?.url,url);
  assert.equal((await move(true)).status,'saved');
  await a.ready();
  assert.equal(a.list().bindings[0]?.relay?.url,relay.url);
  assert.deepEqual(pauses,[],'无法假定已送达旧机');
  assert.deepEqual(pending(),[]);
  await post('run new-only',{target:relay.url});
  await waitFor(()=>a.host.claude.sessions.length===1,'只收取新来源');
  assert.deepEqual(a.host.claude.sessions[0]!.received,['write:new-only']);
});

it('企业微信取平台凭证时更换成员，旧丢弃回执既不补发给原成员，也不转给新成员',async t=>{
  const {platform,...credentials}=config;
  let url='',entered=false;
  let release!:()=>void;
  const blocked=new Promise<void>(resolve=>{release=resolve;});
  const outgoing:string[]=[];
  const host=await jobHost(t,{imFetch:async(input,init)=>{
    const dest=new URL(String(input));
    if (dest.origin===url) return fetch(input,init);
    assert.equal(dest.origin,'https://qyapi.weixin.qq.com');
    if (dest.pathname==='/cgi-bin/gettoken') {
      entered=true;
      await blocked;
    } else outgoing.push(String(init?.body));
    return Response.json({errcode:0,access_token:'demo-local-host',expires_in:3600});
  }});
  const rule:ImRule={platform,projectId:host.repo,environmentId:host.app.getStatus().environmentId,
    name:'原成员',driverId:'claude',senderIds:['old.member'],chatIds:['old.member'],approverIds:[],
    enabled:true,privacy:true,locale:'zh'};
  const {binding}=await host.call('im.save',{commandId:randomUUID(),binding:rule,credentials});
  const token=randomBytes(32).toString('base64url');
  const id=binding.id;
  const receiver=await listenReceiver({bindings:[{id,token,credentials:config}],database:':memory:',
    fetch:async()=>Response.json({errcode:0,access_token:'demo-local-receiver',expires_in:3600})});
  url=receiver.url;
  t.after(()=>receiver.close());
  const list=()=>host.app.ctx.bots.repo.list('');
  const ready=()=>waitFor(()=>list().bindings[0]?.relay?.state==='online','企业微信收件机就绪');
  const result=await host.call('im.setupReceiver',{id,expectedRevision:binding.revision,action:'connect',
    commandId:randomUUID(),relay:{url,token}});
  assert.equal(result.status,'saved');
  await ready();
  const edit={id,expectedRevision:list().bindings[0]!.revision};
  await host.app.close();
  t.mock.method(host.app,'close',async()=>{});
  const now=Date.now();
  const packet=signed(encrypted(envelope('<FromUserName>old.member</FromUserName><CreateTime>'+Math.floor(now/1000)+
    '</CreateTime><MsgType>text</MsgType><MsgId>901</MsgId><Content>ruddan run do-not-share</Content>')),false,now);
  const incoming=await fetch(url+binding.callbackPath+'?'+new URLSearchParams(packet.query),{
    method:'POST',headers:{'content-type':'application/xml'},body:Buffer.from(packet.body),
  });
  assert.equal(incoming.status,200);
  await incoming.text();
  await host.restart();
  await ready();
  await waitFor(()=>list().offline?.length===1,'同步原成员任务');
  try {
    await host.call('im.resolveOffline',{...edit,decision:'discard',inputId:list().offline![0]!.id});
    await waitFor(()=>entered,'模拟平台处于凭据获取中');
    await host.call('im.save',{binding:{...rule,chatIds:['new.member'],senderIds:['new.member']},edit,commandId:randomUUID()});
  } finally { release(); }
  await ready();
  await host.restart();
  await ready();
  assert.deepEqual(outgoing,[]);
  assert.equal(list().recent.filter(m=>m.direction==='out'&&m.action==='reply'&&m.state==='cancelled').length,1);
  assert.equal(host.claude.sessions.length,0);
});

it('手工换机核对期间同一保存命令到达两次，只提交一次且两个窗口都拿到同一版本',async t=>{
  const {a,candidate,intercept,pauses,url}=await station(t);
  const {relay}=await candidate();
  const update={commandId:randomUUID(),edit:a.edit(),binding:a.rule,relay};
  let proceed!:()=>void;
  const resume=new Promise<void>(resolve=>{proceed=resolve;});
  let waiting=false;
  intercept(async target=>{
    assert.equal(target.origin,relay.url);
    intercept(undefined);
    waiting=true;
    await resume;
  });
  const first=a.host.call('im.save',update);
  try {
    await waitFor(()=>waiting,'第一份保存停在核对新机');
    const second=await a.host.call('im.save',update);
    proceed();
    assert.equal((await first).binding.revision,second.binding.revision);
    await a.ready();
    await waitFor(()=>pauses.length===1,'仅一次旧机停用通知');
    assert.deepEqual(pauses,[url]);
    await assert.rejects(a.host.call('im.save',{...update,binding:{...a.rule,privacy:true}}),{code:'conflict'});
    await assert.rejects(a.host.call('im.save',{...update,commandId:randomUUID()}),{code:'conflict'});
  } finally {proceed();await first.catch(()=>{});}
});

it('旧机从离线恢复时必须重新同步，旧的停机确认不能跳过恢复中的任务',async t=>{
  const {a,post,stopReceiver,open,routes,candidate,url,pending,pauses}=await station(t);
  await a.stop();
  assert.equal(await post('run still-on-old'),200);
  await stopReceiver();
  await a.host.restart();
  await waitFor(()=>a.list().bindings[0]?.relay?.state==='offline','原机不可达');
  const next=await candidate();
  assert.equal((await next.check()).status,'sourceUnavailable');
  await open(routes(),Number(new URL(url).port));
  assert.ok(['syncing','busy'].includes((await next.move(true)).status));
  await waitFor(()=>pending().length===1,'原机待办重新同步');
  assert.equal((await next.move(true)).status,'busy');
  assert.equal(a.list().bindings[0]?.relay?.url,url);
  assert.equal((await a.host.call('im.inspectOffline',{...a.edit(),inputId:pending()[0]!.id})).prompt,'still-on-old');
  assert.deepEqual(pauses,[]);
  assert.equal(a.host.claude.sessions.length,0);
});
