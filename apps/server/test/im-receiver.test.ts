import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { BotReceiver } from '../src/im/relay/receiver.ts';
import { DAY, installation, type Pull } from '../src/im/relay/protocol.ts';
import { listenReceiver } from '../src/im/relay/transport.ts';

function setup(t:TestContext) {
  const config={platform:'telegram' as const,botToken:'1:fake',secret:'local_demo'};
  const a={id:randomUUID(),token:randomUUID(),credentials:config};
  const b={...a,id:randomUUID(),token:randomUUID(),credentials:{...config,botToken:'2:fake'}};
  const routes=[{...a,alternatives:[{id:b.id,label:'构建机'}]},b];
  let time=Date.now(),n=0;
  const posts:string[]=[];
  const receiver=new BotReceiver({database:':memory:',bindings:routes,now:()=>time,
    fetch:async (input,init)=>{
      assert.equal(new URL(String(input)).hostname,'api.telegram.org');
      posts.push(JSON.parse(String(init?.body)).text);
      return Response.json({ok:true});
    }});
  t.after(()=>receiver.close());
  const policy={revision:randomUUID(),platform:config.platform,locale:'zh' as const,chatIds:['88'],
    senderIds:['23'],approverIds:[],private:false,cards:true};
  const opts=(route:typeof a,overrides:Partial<Pull>={}):Pull=>{
    const nonce=randomUUID();
    return {nonce,installation:installation(route.token,route.credentials,nonce),policy,hello:true,...overrides};
  };
  const pull=(route:typeof a,overrides?:Partial<Pull>)=>receiver.pull(route.id,opts(route,overrides),new AbortController().signal);
  const send=(text:string,event=++n)=>receiver.receive(a.id,{
    headers:{'x-telegram-bot-api-secret-token':config.secret},body:Buffer.from(JSON.stringify({
      update_id:event,message:{message_id:event,chat:{id:88},from:{id:23},text:'ruddan '+text},
    })),
  });
  return {a,b,pull,opts,receiver,routes,posts,send,advance:(ms:number)=>{time+=ms;},policy};
}

it('收件机 · 离线提示只列明确指定、当前在线且同人、同会话授权的备用机器人，不代为改派',async t=>{
  const {a,b,pull,posts,send,advance,receiver,policy}=setup(t);
  await pull(a);
  advance(21_000);
  const alt=pull(b,{hello:false});
  await send('run 内容不能给备用机器人');
  assert.equal(posts.length,1);
  assert.match(posts[0]!,/构建机/);
  assert.doesNotMatch(posts[0]!,/内容不能给/);
  receiver.pause(b.id,policy.revision);
  assert.equal(await alt,null);
  const others=pull(b,{hello:false,policy:{...policy,revision:randomUUID(),senderIds:['77']}});
  await send('run 另一个');
  assert.doesNotMatch(posts[1]!,/构建机/);
  await receiver.close();
  assert.equal(await others,null);
});

it('收件机 · 只退出本次长轮询，关机后的迟到轮询不再接收，新连接不被旧断线通知关掉',async t=>{
  const {a,opts,receiver,send,posts}=setup(t);
  const old=opts(a,{hello:false});
  const call=(packet:Pull)=>receiver.pull(a.id,packet,new AbortController().signal);
  const pending=call(old);
  receiver.disconnect(a.id,old.nonce);
  assert.equal(await pending,null);
  assert.equal(await call(old),null);
  await send('run pending');
  assert.equal(posts.length,1);
  assert.match(posts[0]!,/任务已排队/);
  const held=await call(opts(a));
  assert.ok(held?.held);
  const live=call(opts(a,{hello:false,ack:held.key}));
  receiver.disconnect(a.id,old.nonce);
  await send('run live');
  assert.equal((await live)?.held,false);
  assert.equal(posts.length,1);
});

it('收件机 · 最近一次同步与收件之间相差 23 小时，不提前删；第 24 小时失效，改绑后旧消息不会再领',async t=>{
  const {a,pull,send,advance,policy}=setup(t);
  await pull(a);
  advance(DAY-3600_000);
  await send('run first');
  await send('run second');
  advance(3601_000);
  assert.equal((await send('run too-late')).status,503);
  const item=await pull(a);
  assert.ok(item?.held);
  assert.equal((await pull(a))?.key,item.key);
  const second=await pull(a,{ack:item.key});
  assert.ok(second?.held);
  assert.notEqual(second.key,item.key);
  advance(DAY-3601_000);
  assert.equal(await pull(a),null);
  advance(21_000);
  await send('run old');
  assert.equal(await pull(a,{policy:{...policy,revision:randomUUID()}}),null);
});

it('收件机 · 连接需要每条绑定的独立令牌和一致的平台身份，缺失、错误或更换后旧凭据不签收',async t=>{
  const {routes,a,b,opts}=setup(t);
  const service=await listenReceiver({database:':memory:',bindings:routes,fetch:async()=>{throw new Error('不应发送');}});
  t.after(()=>service.close());
  const request=async(body:unknown,token?:string)=>{
    const res=await fetch(service.url+'/api/im-receiver/'+a.id,{method:'POST',redirect:'error',
      headers:{'content-type':'application/json',...(token ? {authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
    const text=await res.text();
    assert.ok(!text.includes(a.token) && !text.includes(a.credentials.botToken));
    return res.status;
  };
  assert.equal(await request(opts(a)),401);
  assert.equal(await request(opts(a),b.token),401);
  assert.equal(await request(opts(b),a.token),503);
  assert.equal(await request(opts(a),a.token),200);
  assert.equal((await fetch(service.url+'/')).status,404);
  assert.equal((await fetch(service.url+'/api/')).status,404);
  assert.equal((await fetch(service.url+'/api/im-receiver/'+a.id)).status,405);
});

it('收件机 · 排队期间切入隐私后永不补回原有编号；相同事件不会再次派活',async t=>{
  const {a,pull,send,advance,policy,posts}=setup(t);
  await pull(a);
  advance(25_000);
  await send('run example',500);
  const item=await pull(a,{policy:{...policy,private:true}});
  assert.ok(item?.private);
  const retry=await pull(a);
  assert.equal(retry?.private,true);
  await pull(a,{ack:item.key});
  advance(25_000);
  await send('run example',500);
  assert.equal(posts.length,1);
  assert.equal(await pull(a),null);
});
