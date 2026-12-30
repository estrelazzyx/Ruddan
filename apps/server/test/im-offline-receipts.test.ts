/** FR-ORG-07/15 · 离线提示在取得平台发送凭证后仍要服从最新授权与收件状态。 */
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { signDingTalk, type CallbackRequest, type PlatformConfig } from '@marina/im-gateway';
import { config, encrypted, envelope, signed } from '../../../packages/im-gateway/src/platforms/wecom.test.fixture.ts';
import { BotReceiver } from '../src/im/relay/receiver.ts';
import { DAY, installation, type Policy } from '../src/im/relay/protocol.ts';
import { Replies } from '../src/im/relay/feedback.ts';

const configs = {
  wecom: config,
  dingtalk: {platform:'dingtalk',appKey:'local',robotCode:'bot',appSecret:'test-only',corpId:'internal',
    cardSecret:'card',cardTemplateId:'test.schema',cardRouteKey:'test-key'},
  feishu: {platform:'feishu',appId:'cli_local',appSecret:'test-only',token:'test-verify'},
} satisfies Record<string,PlatformConfig>;
type Channel = keyof typeof configs;

function message(platform:Channel,now:number,cmd:string,id='100'):CallbackRequest {
  const text='ruddan '+cmd;
  if (platform==='wecom') return signed(encrypted(envelope(
    `<FromUserName>23</FromUserName><CreateTime>${Math.floor(now/1000)}</CreateTime>`+
    `<MsgType>text</MsgType><MsgId>${id}</MsgId><Content><![CDATA[${text}]]></Content>`)),false,now);
  if (platform==='dingtalk') return {
    headers:{timestamp:String(now),sign:signDingTalk(configs.dingtalk.appSecret,String(now))},
    body:Buffer.from(JSON.stringify({msgtype:'text',senderStaffId:'23',conversationType:'1',conversationId:'A',msgId:id,text:{content:text}})),
  };
  return {headers:{},body:Buffer.from(JSON.stringify({
    header:{event_type:'im.message.receive_v1',app_id:configs.feishu.appId,token:configs.feishu.token,event_id:id},
    event:{sender:{sender_type:'user',sender_id:{open_id:'23'}},
      message:{chat_id:'chat',message_id:id,message_type:'text',content:JSON.stringify({text})}},
  }))};
}

async function fixture(t:TestContext,platform:Channel,cmd='run private-task',batch=false) {
  const credentials=configs[platform];
  const a={id:randomUUID(),token:randomUUID(),credentials};
  const b={...a,id:randomUUID(),token:randomUUID()};
  const posts:string[]=[];
  let complete!:()=>void;
  const gate=new Promise<void>(resolve=>{complete=resolve;});
  let now=1_810_000_000_000;
  let waiting=false;
  const receiver=new BotReceiver({database:':memory:',now:()=>now,
    bindings:[{...a,alternatives:[{id:b.id,label:'备用环境'}]},b],
    fetch:async(url,init)=>{
      const path=new URL(String(url)).pathname;
      if (/\/(gettoken|accessToken|internal)$/.test(path)) {
        waiting=true;
        await gate;
        if (platform==='wecom') return Response.json({errcode:0,access_token:'fake',expires_in:7200});
        if (platform==='dingtalk') return Response.json({accessToken:'fake',expireIn:7200});
        return Response.json({code:0,tenant_access_token:'fake',expire:7200});
      }
      posts.push(String(init?.body));
      return Response.json({errcode:0,code:0,processQueryKey:'posted'});
    }});
  t.after(async()=>{complete();await receiver.close();});
  const policy:Policy={platform,revision:randomUUID(),senderIds:['23'],approverIds:[],private:false,cards:true,locale:'zh',
    chatIds:[platform==='wecom'?'23':platform==='dingtalk'?'user:23':'chat']};
  const pull=(route:typeof a,change:Partial<Policy>={},hello=true,ack?:string)=>{
    const nonce=randomUUID();
    return receiver.pull(route.id,{policy:{...policy,...change},installation:installation(route.token,credentials,nonce),
      nonce,hello,ack},new AbortController().signal);
  };
  await pull(a);
  now+=21_000;
  const peer=pull(b,{},false);
  assert.equal((await receiver.receive(a.id,message(platform,now,cmd))).status,200);
  if (batch) {
    assert.equal((await receiver.receive(a.id,message(platform,now,cmd,'101'))).status,200);
    assert.equal((await receiver.receive(a.id,message(platform,now,'status','102'))).status,200);
  }
  const fresh=async()=>{
    now+=21_000;
    assert.equal((await receiver.receive(a.id,message(platform,now,'run private-task','103'))).status,200);
  };
  await setImmediate();
  assert.equal(waiting,true);
  assert.equal(posts.length,0);
  const release=async()=>{
    complete();
    await setImmediate();
    return posts.slice();
  };
  const finish=async()=>{
    await release();
    await receiver.close();
    assert.equal(await peer,null);
    assert.doesNotMatch(posts.join(''),/private-task/);
    return posts;
  };
  return {a,b,receiver,policy,finish,pull,release,fresh,expire:()=>{now+=DAY;}};
}

for (const platform of Object.keys(configs) as Channel[]) {
  it('FR-ORG-15 · '+platform+' 多条回执等待发送时开关隐私，后续未同步的任务不恢复排队号或备选名',async t=>{
    const f=await fixture(t,platform,'run private-task',true);
    const first=await f.pull(f.a,{private:true});
    assert.ok(first?.held && first.private);
    const same=await f.pull(f.a,{private:false});
    assert.equal(same?.key,first.key);
    assert.equal(same?.private,true);
    const prior=await f.release();
    assert.equal(prior.length,3);
    assert.match(prior.join(''),/开始同步/);
    assert.match(prior.join(''),/任务已排队/);
    assert.doesNotMatch(prior.join(''),/Q-|备用环境|撤回|项等待同步/);
    // 仅关闭隐私后新发的任务应有撤回号和备选环境。
    await f.fresh();
    const posts=await f.finish();
    assert.equal(posts.length,4);
    assert.match(posts[3]!,/ruddan cancel Q-/);
    assert.match(posts[3]!,/备用环境/);
  });
  it('FR-ORG-15 · '+platform+' 等待发送凭证时，备选离线或开启隐私即隐藏名称，仍能在原机撤回',async t=>{
    for (const hidden of [true,false]) {
      const f=await fixture(t,platform);
      const next=hidden ? f.pull(f.b,{private:true},false) : f.receiver.pause(f.b.id,f.policy.revision);
      const posts=await f.finish();
      assert.equal(posts.length,1);
      assert.match(posts[0]!,/ruddan cancel Q-/);
      assert.doesNotMatch(posts[0]!,/备用环境/);
      if (next) assert.equal(await next,null);
    }
  });
  it('FR-ORG-15 · '+platform+' 撤销、改绑、超时、已确认同步，均不再发送旧排队提示',async t=>{
    for (const action of ['pause','replace','expire','ack']) {
      const f=await fixture(t,platform);
      if (action==='pause') f.receiver.pause(f.a.id,f.policy.revision);
      if (action==='replace') await f.pull(f.a,{revision:randomUUID(),senderIds:['24']});
      if (action==='expire') f.expire();
      if (action==='ack') {
        const item=await f.pull(f.a);
        assert.ok(item?.held);
        await f.pull(f.a,{},true,item.key);
      }
      assert.deepEqual(await f.finish(),[],action);
    }
  });
  it('FR-ORG-15 · '+platform+' 开始同步不再给撤回编号，查询在途切隐私后隐藏计数',async t=>{
    for (const command of ['run private-task','status']) {
      const f=await fixture(t,platform,command);
      const item=await f.pull(f.a,{private:true});
      const posts=await f.finish();
      assert.equal(posts.length,1);
      assert.doesNotMatch(posts[0]!,/Q-|备用环境|撤回|项等待同步/);
      if (command!=='status') {
        assert.ok(item?.private && item.held);
        assert.match(posts[0]!,/开始同步/);
      }
    }
  });
}

it('FR-ORG-15 · 关闭时留出已落盘提示的完成时间，超时后才返回的凭证不得再触发发送',async t=>{
  for (const late of [false,true]) {
    const f=await fixture(t,'wecom');
    const closing=f.receiver.close();
    if (late) await closing;
    const posts=await f.finish();
    await closing;
    assert.equal(posts.length,late?0:1);
  }
});

it('FR-ORG-15 · 读取当前状态失败不发旧回执，不把故障中的内容写入提示',async t=>{
  const log=t.mock.method(console,'error',()=>{});
  let posted=false;
  const replies=new Replies(async()=>{posted=true; throw new Error('不应发送');});
  await replies.send({id:randomUUID(),token:randomUUID(),credentials:config},{chatId:'23'},'key',()=>{
    throw new Error('private-task');
  });
  await replies.close();
  assert.equal(posted,false);
  assert.equal(log.mock.callCount(),1);
  assert.doesNotMatch(JSON.stringify(log.mock.calls[0]!.arguments),/private-task/);
});

it('FR-ORG-15 · 整 24 小时不计入待同步与容量，过期编号不能撤回，同批较新项仍可领取',async t=>{
  const start=1_810_000_000_000;
  const credentials={platform:'telegram' as const,secret:'local_example',botToken:'99:local'};
  const id=randomUUID(),token=randomUUID();
  const policy:Policy={platform:'telegram',revision:randomUUID(),chatIds:['88'],senderIds:['23'],
    approverIds:[],locale:'zh',private:false,cards:true};
  let now=start-21_000,seq=0;
  const posts:string[]=[];
  const svc=new BotReceiver({database:':memory:',bindings:[{id,token,credentials}],now:()=>now,
    fetch:async(_,init)=>{
      posts.push(JSON.parse(String(init?.body)).text);
      return Response.json({ok:true});
    }});
  t.after(()=>svc.close());
  const poll=()=>{
    const nonce=randomUUID();
    return svc.pull(id,{nonce,installation:installation(token,credentials,nonce),hello:true,policy},new AbortController().signal);
  };
  const send=async (cmd:string)=>{
    const prior=posts.length;
    const body={update_id:++seq,message:{message_id:seq,chat:{id:88},from:{id:23},text:'ruddan '+cmd}};
    const result=await svc.receive(id,{headers:{'x-telegram-bot-api-secret-token':credentials.secret},
      body:Buffer.from(JSON.stringify(body))});
    assert.equal(result.status,200);
    assert.equal(posts.length,prior+1);
    return posts.at(-1)!;
  };
  await poll();
  const keys:string[]=[];
  // 两批相隔 65 秒，避开每分钟的接收上限。仅推进注入时钟，不唤醒清理定时器。
  for(let i=0;i<100;i++) {
    now=start+(i<50?0:65_000);
    const key=(await send('run item-'+i)).match(/Q-[0-9A-F]{16}/)?.[0];
    assert.ok(key);
    keys.push(key);
  }
  now=start+DAY-120_000;
  assert.equal((await poll())?.key,keys[0]);
  now=start+DAY-1;
  assert.match(await send('status'),/仍有 100 项/);
  assert.match(await send('run full'),/队列已满/);
  now++;
  assert.match(await send('status'),/仍有 50 项/);
  assert.match(await send('cancel '+keys[1]),/无法确认撤回/);
  assert.match(await send('run new'),/任务已排队/);
  assert.match(await send('status'),/仍有 51 项/);
  assert.equal((await poll())?.key,keys[50]);
});
