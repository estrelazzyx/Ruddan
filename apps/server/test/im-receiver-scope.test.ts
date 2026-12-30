import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { BotReceiver } from '../src/im/relay/receiver.ts';
import { sharesMemberScope } from '../src/im/relay/config.ts';
import { installation } from '../src/im/relay/protocol.ts';

it('收件机 · 钉钉缺少企业、跨企业成员、跨飞书应用及未核清的 Slack 账号不提示改派',()=>{
  for (const platform of ['wecom','dingtalk'] as const) {
    assert.equal(sharesMemberScope({platform},{platform}),false);
    assert.equal(sharesMemberScope({platform,corpId:'a'},{platform,corpId:'b'}),false);
    assert.equal(sharesMemberScope({platform,corpId:'a'},{platform,corpId:'a'}),true);
  }
  assert.equal(sharesMemberScope({platform:'feishu',appId:'a'},{platform:'feishu',appId:'b'}),false);
  assert.equal(sharesMemberScope({platform:'slack',botToken:'a'},{platform:'slack',botToken:'b'}),false);
  assert.equal(sharesMemberScope({platform:'telegram'},{platform:'discord'}),false);
});

function fixture(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'ruddan-receiver-'));
  const token=randomUUID(),id=randomUUID();
  const database=join(dir,'queue.sqlite');
  const policy={revision:randomUUID(),platform:'telegram' as const,locale:'zh' as const,chatIds:['88'],
    senderIds:['23'],approverIds:[],private:false,cards:true};
  const posts:string[]=[];
  let time=Date.now();
  let service:BotReceiver|undefined;
  const open=(num=1)=>{
    const credentials={platform:policy.platform,secret:'fake_'+num,botToken:num+':fake'};
    const receiver=new BotReceiver({database,bindings:[{id,token,credentials}],now:()=>time,
      fetch:async (_url,init)=>{
        posts.push(JSON.parse(String(init?.body)).text);
        return Response.json({ok:true});
      }});
    service=receiver;
    const pull=(binding=policy)=>{
      const nonce=randomUUID();
      return receiver.pull(id,{nonce,installation:installation(token,credentials,nonce),hello:true,policy:binding},
        new AbortController().signal);
    };
    const send=async (n:number,actor=23)=>{
      time+=21_000;
      return receiver.receive(id,{headers:{'x-telegram-bot-api-secret-token':credentials.secret},
        body:Buffer.from(JSON.stringify({update_id:n,message:{message_id:n,chat:{id:88},from:{id:actor},text:'ruddan run requested'}}))});
    };
    return {receiver,pull,send};
  };
  t.after(async()=>{ await service?.close();rmSync(dir,{recursive:true,force:true}); });
  return {id,policy,posts,open};
}

it('收件机 · 改绑后迟到的旧轮询不能覆盖新授权或抹掉新收的消息，重启后仍然成立',async t=>{
  const {id,policy,posts,open}=fixture(t);
  const a=open();
  const next={...policy,revision:randomUUID(),senderIds:['24']};
  await a.pull();
  await a.pull(next);
  await a.send(1,24);
  assert.equal(posts.length,1);
  await a.receiver.close();
  const b=open();
  await assert.rejects(async()=>b.pull());
  b.receiver.pause(id,policy.revision);
  await b.send(2);
  assert.equal(posts.length,1);
  assert.equal((await b.pull(next))?.held,true);
});

it('收件机 · 暂停在握手之前到达或主机已断开时，旧授权同样不得重新登记',async t=>{
  const {id,policy,open}=fixture(t);
  const a=open();
  a.receiver.pause(id,policy.revision);
  await assert.rejects(async()=>a.pull());
  const next={...policy,revision:randomUUID()};
  await a.pull(next);
  a.receiver.pause(id,next.revision);
  await a.receiver.close();
  const b=open();
  await assert.rejects(async()=>b.pull(next));
  assert.equal((await b.send(1)).status,503);
});

it('收件机 · 同一绑定在收件端换用不同机器人时，先前成员授权和待核对正文不可沿用',async t=>{
  const {policy,open,posts}=fixture(t);
  const a=open();
  await a.pull();
  await a.send(1);
  assert.equal(posts.length,1);
  await a.receiver.close();
  const b=open(2);
  assert.equal((await b.send(2)).status,503);
  assert.equal(posts.length,1);
  assert.equal(await b.pull({...policy,revision:randomUUID()}),null);
  await b.send(3);
  assert.equal(posts.length,2);
});
