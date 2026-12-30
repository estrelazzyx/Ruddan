import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { type ReceiverRoute } from '../src/im/relay/config.ts';
import { managedConfig, pendingBinding, saveSuggestions } from '../src/im/relay/local-config.ts';
import { manage } from '../src/im/relay/manage.ts';
import { installation, type Policy } from '../src/im/relay/protocol.ts';
import { waitFor } from './helpers.ts';
import { BotReceiver } from '../src/im/relay/receiver.ts';

function fixture(t:TestContext,n=3) {
  const dir=mkdtempSync(join(tmpdir(),'ruddan-choices-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for (let i=0;i<n;i++) {
    const id=randomUUID();
    const entry:ReceiverRoute={id,token:randomUUID(),credentials:{
      platform:'telegram',botToken:'177:'+randomUUID(),secret:'verification_'+i,
    }};
    pendingBinding(dir,47910,entry,()=>{})(id);
  }
  const read=()=>managedConfig(dir).bindings;
  const routes=read();
  const [first,second,third]=routes;
  const source=first!;
  const other=second!;
  const file=join(dir,'bindings',source.id+'.suggestions');
  const choice={id:source.id,choices:[{id:other.id,label:'开发机'}]};
  return {dir,source,other,third:third!,routes,read,file,choice};
}

function answer(routes:ReceiverRoute[],...steps:string[]) {
  const log:string[]=[];
  const run=manage({show:item=>log.push(item),ask:async label=>{
    log.push(label);
    assert.ok(steps.length,'未预期的提问 '+label);
    return steps.shift()!;
  }},routes);
  return run.then(result=>{
    assert.equal(steps.length,0);
    for(const route of routes) {
      assert.ok(!log.join('').includes(route.token));
      assert.ok(!log.join('').includes(route.credentials.botToken!));
    }
    return result;
  });
}

it('管理向导 · 保持原编号，确认前不写入，重复编号、错误名称和令牌可纠正',async t=>{
  const {dir,routes,source,other,third,file,read}=fixture(t);
  assert.equal(await answer(routes,'1'),'add');
  assert.equal(await answer(routes,'0'),'quit');
  assert.equal(await answer(routes,'2','1','3,2','编译机','构建机','0'),'quit');
  const result=await answer(routes,'2','1','1','4','2,2','3，2',source.token,'编译机','编译机','a/b','构建机','1');
  assert.deepEqual(result,{id:source.id,choices:[{id:third.id,label:'编译机'},{id:other.id,label:'构建机'}]});
  assert.ok(!existsSync(file));
  assert.ok(typeof result==='object');
  saveSuggestions(dir,routes,result);
  const next=read();
  assert.deepEqual(next[0]!.alternatives,result.choices);
  assert.equal(next[1]!.alternatives,undefined);
  const saved=readFileSync(file,'utf8');
  for (const r of routes) for (const field of [r.token,r.credentials.botToken!,r.credentials.secret!]) assert.ok(!saved.includes(field));
  if (process.platform!=='win32') assert.equal(statSync(file).mode&0o777,0o600);
  const clear=await answer(next,'2','1','0','1');
  assert.ok(typeof clear==='object');
  saveSuggestions(dir,next,clear);
  assert.deepEqual(read(),routes);
  assert.ok(!existsSync(join(dir,'queue.sqlite')));
});

it('备选 · 同一份配置被另一窗口先保存、重号、自指或超过五项均拒绝',t=>{
  const {dir,routes,source,other,choice,read}=fixture(t,7);
  const save=(choices:typeof choice.choices)=>saveSuggestions(dir,routes,{id:source.id,choices});
  assert.throws(()=>save([{id:source.id,label:'自己'}]));
  assert.throws(()=>save([{id:other.id,label:other.token}]));
  assert.throws(()=>save(routes.slice(1).map((r,i)=>({id:r.id,label:'测试'+i}))));
  assert.throws(()=>save([choice.choices[0]!,choice.choices[0]!]));
  assert.throws(()=>save([{id:randomUUID(),label:'未知'}]));
  const five=routes.slice(1,6).map((r,i)=>({id:r.id,label:'测试'+i}));
  save(five);
  assert.throws(()=>save([]),/名单已变化/);
  assert.deepEqual(read()[0]!.alternatives,five);
  assert.equal(readdirSync(join(dir,'bindings')).filter(f=>f.endsWith('.tmp')).length,0);
});

it('备选 · 目标被删除或凭据轮换不沿用旧名称，源配置和其他机器人照常加载',t=>{
  const {dir,routes,source,other,choice,read}=fixture(t);
  saveSuggestions(dir,routes,choice);
  const peer=join(dir,'bindings',other.id+'.json');
  const changed={...other,token:randomUUID()};
  writeFileSync(peer,JSON.stringify({port:47910,bindings:[changed]}));
  assert.equal(read()[0]!.alternatives,undefined);
  unlinkSync(peer);
  assert.deepEqual(read().find(b=>b.id===source.id),source);
});

it('备选 · 不在不同平台或无法核对的企业间建立提示',async t=>{
  const {dir,routes,choice}=fixture(t,2);
  const [left,right]=routes;
  const a:ReceiverRoute={...left!,credentials:{platform:'feishu',appId:'cli_one',appSecret:'mock',token:'mock'}};
  const b:ReceiverRoute={...right!,credentials:{...a.credentials,appId:'cli_two'}};
  for(const pair of [[a,b],[a,right!]]) {
    assert.equal(await answer(pair,'2','1'),'quit');
    assert.throws(()=>saveSuggestions(dir,pair,choice),/选择备选/);
  }
});

it('备选 · 不跟随符号链接，不覆写旁路文件',{skip:process.platform==='win32'},t=>{
  const {dir,routes,file,choice,read}=fixture(t);
  const victim=join(dir,'untouched.txt');
  writeFileSync(victim,'untouched');
  symlinkSync(victim,file);
  assert.throws(read);
  assert.throws(()=>saveSuggestions(dir,routes,choice));
  assert.equal(readFileSync(victim,'utf8'),'untouched');
});

it('重启读到向导备选 · 只有同一成员和会话的在线备选可见，原任务仍仅在来源等待',async t=>{
  const {dir,routes,read,source,other,choice}=fixture(t,2);
  saveSuggestions(dir,routes,choice);
  let now=Date.now();
  const posts:string[]=[];
  const receiver=new BotReceiver({bindings:read(),database:':memory:',now:()=>now,fetch:async(url,init)=>{
    assert.ok(String(url).includes(source.credentials.botToken!),'不应向备选机器人的平台会话发消息');
    posts.push(JSON.parse(String(init?.body)).text);
    return Response.json({ok:true});
  }});
  t.after(()=>receiver.close());
  const policy:Policy={platform:'telegram',revision:randomUUID(),locale:'zh',cards:true,private:false,
    chatIds:['88'],senderIds:['23'],approverIds:[]};
  const pull=(b:ReceiverRoute,extra:Partial<Policy>={},hello=false)=>{
    const nonce=randomUUID();
    return receiver.pull(b.id,{nonce,installation:installation(b.token,b.credentials,nonce),policy:{...policy,...extra},hello},
      new AbortController().signal);
  };
  assert.equal(await pull(source,{},true),null);
  now+=22_000;
  const send=async()=>{
    const key=posts.length+1;
    const out=await receiver.receive(source.id,{headers:{'x-telegram-bot-api-secret-token':source.credentials.secret!},
      body:Buffer.from(JSON.stringify({update_id:key,message:{message_id:key,chat:{id:88},from:{id:23},
        text:'ruddan run PRIVATE_BODY_'+key}}))});
    assert.equal(out.status,200);
    await new Promise<void>(done=>setImmediate(done));
    assert.equal(posts.length,key);
    const reply=posts.at(-1)!;
    assert.match(reply,/该环境离线，任务已排队/);
    assert.doesNotMatch(reply,/PRIVATE_BODY/);
    return reply;
  };
  assert.doesNotMatch(await send(),/开发机/);
  let peer=pull(other);
  assert.match(await send(),/开发机/);
  for (const next of [{senderIds:['24']},{chatIds:['89']},{private:true}]) {
    const previous=peer;
    peer=pull(other,{...next,revision:randomUUID()});
    assert.equal(await previous,null);
    assert.doesNotMatch(await send(),/开发机/);
  }
  assert.equal(await pull(other,{revision:randomUUID()},true),null);
  assert.equal(await peer,null);
  assert.ok(await pull(source,{},true));
});

it('备选刚完成握手时等首个取件请求，只有真实在线且仍获授权的备选才展示',async t=>{
  const {dir,routes,read,source,other,choice}=fixture(t,2);
  saveSuggestions(dir,routes,choice);
  let now=Date.now();
  const posts:string[]=[];
  const receiver=new BotReceiver({bindings:read(),database:':memory:',now:()=>now,fetch:async(url,init)=>{
    assert.ok(String(url).includes(source.credentials.botToken!));
    posts.push(JSON.parse(String(init?.body)).text);
    return Response.json({ok:true});
  }});
  t.after(()=>receiver.close());
  const policy:Policy={platform:'telegram',revision:randomUUID(),locale:'zh',cards:true,private:false,
    chatIds:['88'],senderIds:['23'],approverIds:[]};
  const pull=(b:ReceiverRoute,hello:boolean,change:Partial<Policy>={})=>{
    const nonce=randomUUID();
    return receiver.pull(b.id,{nonce,installation:installation(b.token,b.credentials,nonce),policy:{...policy,...change},hello},
      new AbortController().signal);
  };
  await pull(source,true);
  now+=22_000;
  const send=async(change:Partial<Policy>|null,privacyCycle=false)=>{
    const id=posts.length+1;
    await pull(other,true);
    const body=Buffer.from(JSON.stringify({update_id:id,message:{message_id:id,chat:{id:88},from:{id:23},text:'ruddan run PRIVATE'}}));
    assert.equal((await receiver.receive(source.id,{headers:{'x-telegram-bot-api-secret-token':source.credentials.secret!},body})).status,200);
    if (privacyCycle) await pull(other,true,{private:true});
    if (change) void pull(other,false,change);
    await waitFor(()=>posts.length===id,'离线回复');
    assert.match(posts.at(-1)!,/任务已排队/);
    assert.doesNotMatch(posts.at(-1)!,/PRIVATE/);
    return posts.at(-1)!;
  };
  assert.match(await send({}),/开发机/);
  assert.doesNotMatch(await send({private:true}),/开发机/);
  assert.doesNotMatch(await send({senderIds:['42']}),/开发机/);
  assert.doesNotMatch(await send({},true),/开发机/);
  assert.doesNotMatch(await send(null),/开发机/);
  assert.doesNotMatch(await send({revision:randomUUID()}),/开发机/);
  assert.ok(await pull(source,true));
});
