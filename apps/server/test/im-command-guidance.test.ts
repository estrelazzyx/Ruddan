import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import type { ImPlatform } from '@marina/contracts';
import { receivePlatform, type CallbackRequest } from '@marina/im-gateway';
import { discord, feishu, hook, sample, simulatedDelivery, slack, type Hook } from '../src/im/platforms/loopback.test.fixture.ts';
import { installation, type Policy } from '../src/im/relay/protocol.ts';
import { BotReceiver } from '../src/im/relay/receiver.ts';
import { jobHost } from './job-host.ts';
import { waitFor } from './helpers.ts';

const topic='1234.456';
const channels:ImPlatform[]=['discord','telegram','slack','feishu','dingtalk','wecom'];

function request(event:Hook):CallbackRequest {
  return {headers:Object.fromEntries(new Headers(event.headers)),query:Object.fromEntries(event.query??[]),
    body:Buffer.from(event.body??'')};
}

function message(p:ImPlatform, id:string, cmd:string, thread=false):Hook {
  const chat=sample[p].chat;
  const [op,arg]=cmd.split(' ');
  if(p==='discord') return discord({id,type:2,channel_id:chat,member:{user:{id:'33'}},
    data:{name:'ruddan',type:1,options:[{type:1,name:op,...(arg ? {options:[{type:3,name:op==='run'?'task':'ref',value:arg}]} : {})}]}});
  if(p==='slack') return thread ? slack({type:'event_callback',event_id:id,event:{
    type:'app_mention',text:'<@rd> ruddan '+cmd,channel:chat,user:'33',ts:id+'.01',thread_ts:topic,
  }}) : slack(new URLSearchParams({command:'/ruddan',text:cmd,user_id:'33',channel_id:chat,trigger_id:id}));
  if(p==='telegram') return {headers:{'x-telegram-bot-api-secret-token':'bot-test'},body:JSON.stringify({
    update_id:Number(id),message:{from:{id:33},message_id:Number(id),chat:{id:Number(chat),type:'supergroup'},
      is_topic_message:true,message_thread_id:19,text:'/ruddan@rd_test_bot '+cmd},
  })};
  if(p==='feishu') return feishu({schema:'2.0',header:{app_id:'cli_test',token:'verify',event_id:id,event_type:'im.message.receive_v1'},
    event:{sender:{sender_id:{open_id:'33'},sender_type:'user'},message:{chat_id:chat,message_id:'om_'+id,message_type:'text',
      content:JSON.stringify({text:'@_user_1 ruddan '+cmd})}}});
  return hook(p,id,'33','ruddan '+cmd);
}

function check(p:ImPlatform, body:string, type:'help'|'cancel',thread=false) {
  const verbs=type==='help'?['run','status']:['cancel'];
  for(const verb of verbs) {
    const prefix=p==='discord'||p==='telegram'||p==='slack' && !thread ? '/ruddan ' : 'ruddan ';
    assert.ok(body.includes(prefix+verb),p+' '+prefix+verb);
  }
  if(thread) {
    assert.match(body,/讨论串|thread/i);
    assert.match(body,/提及|mention/i);
    assert.doesNotMatch(body,/\/ruddan/);
    assert.equal(JSON.parse(body).thread_ts,topic);
  }
  if(p==='dingtalk'||p==='feishu') assert.match(body,/提及|mention/i);
  if(p==='telegram') {
    assert.equal(JSON.parse(body).message_thread_id,19);
    assert.match(body,/话题|topic/i);
  }
  if(p==='discord' && type==='cancel') assert.match(body,/\bref\b/);
}

it('FR-ORG-07 · 收到帮助后给出该平台原生用法，讨论串中不会引导去频道主区',async t=>{
  const {imFetch,notifications}=simulatedDelivery();
  const f=await jobHost(t,{imFetch});
  let serial=500;
  for(const [i,p] of [...channels,'slack' as const].entries()) {
    const thread=i===channels.length;
    await t.test(p+(thread?' thread':''),async()=>{
      const {chat,credentials}=sample[p];
      const {binding}=await f.call('im.save',{commandId:randomUUID(),credentials,binding:{
        name:'check-'+serial,platform:p,environmentId:f.app.getStatus().environmentId,projectId:f.repo,driverId:'claude',
        senderIds:['33'],approverIds:[],chatIds:[chat],enabled:true,privacy:true,locale:thread?'en':'zh',
      }});
      const event=request(message(p,String(++serial),'help',thread));
      const before=notifications.length;
      for(let i=0;i<2;i++) assert.equal(f.app.ctx.bots.receive(binding.id,event).status,200);
      await waitFor(()=>notifications.length>before,'原位帮助');
      assert.equal(notifications.length,before+1);
      assert.equal(f.claude.sessions.length,0);
      check(p,notifications[before]!.body,'help',thread);
    });
  }
});

for(const [i,p] of [...channels,'slack' as const].entries()) {
  const thread=i===channels.length;
  it('FR-ORG-15 · '+p+(thread?' thread':'')+' 离线指令留在原位置，按排队编号仅能撤回一次',async t=>{
    const {imFetch,notifications}=simulatedDelivery();
    const {chat,credentials}=sample[p];
    const route={id:randomUUID(),token:randomUUID(),credentials:{platform:p,...credentials}};
    const r=new BotReceiver({database:':memory:',fetch:imFetch,bindings:[route]});
    t.after(()=>r.close());
    const nonce=randomUUID();
    const policy:Policy={platform:p,revision:randomUUID(),chatIds:[chat],senderIds:['33'],approverIds:[],locale:thread?'zh':'en',
      private:false,cards:true};
    await r.pull(route.id,{policy,nonce,installation:installation(route.token,route.credentials,nonce),hello:true},
      new AbortController().signal);
    r.disconnect(route.id,nonce);
    let serial=700;
    const post=async(cmd:string)=>{
      const input=request(message(p,String(++serial),cmd,thread));
      const before=notifications.length;
      for(let i=0;i<2;i++) assert.equal((await r.receive(route.id,input)).status,200);
      await waitFor(()=>notifications.length>before,'离线提示');
      assert.equal(notifications.length,before+1);
      return notifications[before]!.body;
    };
    check(p,await post('help'),'help',thread);
    const queued=await post('run test');
    check(p,queued,'cancel',thread);
    const ticket=queued.match(/Q-[A-F0-9]{16}/)?.[0];
    assert.ok(ticket);
    assert.match(await post('cancel '+ticket),/Withdrawn|已在同步前撤回/);
    assert.match(await post('cancel '+ticket),/Could not confirm|无法确认撤回/);
  });
}

it('管理员登记示例的六个 Discord 子命令均能按原生交互送达，不需要拼成一条自由文本',()=>{
  const doc=readFileSync(new URL('../../../packages/im-gateway/docs/discord.md',import.meta.url),'utf8');
  const raw=/```json\n([\s\S]+?)\n```/.exec(doc)?.[1];
  assert.ok(raw);
  type Option={type:number;name:string;options?:{type:number;name:string;required:boolean}[]};
  const definition=JSON.parse(raw) as {type:number;name:string;options:Option[]};
  assert.equal(definition.type,1);
  assert.equal(definition.name,'ruddan');
  const expected:Record<string,string[]>={run:['task','test'],status:['ref','R-0123456789'],
    approve:['code','demo'],reject:['code','demo'],cancel:['ref','Q-0123456789ABCDEF']};
  assert.deepEqual(definition.options.map(o=>o.name).sort(),['approve','cancel','help','reject','run','status']);
  const {chat,credentials}=sample.discord;
  for(const opt of definition.options){
    assert.equal(opt.type,1);
    const [name,value]=expected[opt.name]??[];
    const options=opt.options?.map(o=>({type:o.type,name:o.name,value}));
    if(name) assert.deepEqual(opt.options?.map(o=>[o.type,o.name,o.required]),[[3,name,opt.name!=='status']]);
    else assert.equal(options,undefined);
    const packet=discord({id:'11',type:2,channel_id:chat,member:{user:{id:'33'}},
      data:{name:definition.name,type:definition.type,options:[{type:opt.type,name:opt.name,options}]}});
    const result=receivePlatform({platform:'discord',...credentials},request(packet));
    assert.ok(result.ok);
    assert.equal(result.event.kind,'message');
    assert.equal(result.event.text,['ruddan',opt.name,...(value?[value]:[])].join(' '));
  }
});
