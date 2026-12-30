// 只往临时回环服务发 HTTP。两个平台的发送请求均在进程内接住。
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { jobHost } from '../../../test/job-host.ts';
import { waitFor } from '../../../test/helpers.ts';

type Platform = 'slack' | 'telegram';
type Body = {
  channel?: string; thread_ts?: string; reply_broadcast?: boolean; chat_id?: string; message_thread_id?: number;
  text: string; blocks?: { elements?: { value: string }[] }[];
  reply_markup?: { inline_keyboard: { callback_data: string }[][] };
};

async function setup(t: TestContext, platform: Platform, privacy = false) {
  const slack = platform === 'slack';
  const chat = slack ? 'C01' : '-10001';
  const messages: Body[] = [];
  let refuse = false;
  const host = await jobHost(t,{ imFetch:async (url,init) => {
    assert.equal(new URL(String(url)).hostname, slack?'slack.com':'api.telegram.org');
    messages.push(JSON.parse(String(init?.body)));
    return Response.json(refuse ? {ok:false,error:'thread_not_found'} : {ok:true});
  } });
  const secret = 'simulated-only';
  const {binding} = await host.call('im.save', { commandId:randomUUID(), credentials:{secret,botToken:slack?'bot':'321:fake'},
    binding:{name:platform,platform,environmentId:host.app.getStatus().environmentId,projectId:host.repo,driverId:'claude',
      chatIds:[chat],senderIds:['33'],approverIds:['33'],enabled:true,privacy,locale:'zh'} });
  let url = (await host.app.listen(0)).url;
  const restart = async () => { await host.restart(); url = (await host.app.listen(0)).url; };
  const records = () => host.app.ctx.bots.repo.list(url).recent;
  const settled = () => waitFor(()=>!records().some(r=>r.state==='working'||r.state==='queued'),'等待回环任务及回执落库');
  let seq = 0;
  async function send(topic: string | undefined, text: string, button=false, repeat=false) {
    assert.equal(new URL(url).hostname,'127.0.0.1');
    const id = repeat ? seq : ++seq;
    const ts = String(Math.floor(Date.now()/1000));
    const headers: Record<string,string> = {'content-type':'application/json'};
    let body;
    if (slack) {
      const message = {ts:'1900000100.'+String(id).padStart(6,'0'),thread_ts:topic};
      if (button) {
        headers['content-type']='application/x-www-form-urlencoded';
        body = new URLSearchParams({payload:JSON.stringify({type:'block_actions',channel:{id:chat},user:{id:'33'},
          container:{type:'message',channel_id:chat,message_ts:message.ts},message,
          actions:[{type:'button',value:text,action_ts:message.ts}]})}).toString();
      } else {
        body = JSON.stringify({type:'event_callback',event_id:'event-'+id,
          event:{...message,type:'app_mention',channel:chat,user:'33',text:'<@BOT> ruddan '+text}});
      }
      headers['x-slack-request-timestamp']=ts;
      headers['x-slack-signature']='v0='+createHmac('sha256',secret).update('v0:'+ts+':'+body).digest('hex');
    } else {
      headers['x-telegram-bot-api-secret-token']=secret;
      const message = {chat:{id:Number(chat),type:'supergroup',is_forum:true},message_id:id,
        ...(topic !== undefined ? {message_thread_id:Number(topic),is_topic_message:true} : {})};
      const from = {id:33};
      body = JSON.stringify({update_id:id,...(button
        ? {callback_query:{id:'button-'+id,from,data:text,message:{...message,from:{id:321}}}}
        : {message:{...message,from,text:'ruddan '+text}})});
    }
    const response = await fetch(url+binding.callbackPath,{method:'POST',redirect:'error',headers,body});
    const receipt = await response.text();
    assert.equal(response.status,200);
    if (button && !slack) assert.equal(JSON.parse(receipt).method,'answerCallbackQuery');
  }
  const routed = (batch:Body[],topic?:string) => {
    assert.ok(batch.length);
    for (const message of batch) {
      assert.equal(slack?message.channel:message.chat_id,chat);
      if (slack) {
        assert.equal(message.thread_ts,topic);
        assert.notEqual(message.reply_broadcast,true);
      } else assert.equal(message.message_thread_id,topic===undefined ? undefined : Number(topic));
    }
  };
  async function exchange(topic:string|undefined,text:string,button=false) {
    const previous=messages.length;
    await send(topic,text,button);
    await settled();
    const next=messages.slice(previous);
    routed(next,topic);
    return next;
  }
  return {host,binding,records,send,settled,restart,messages,exchange,routed,
    first:slack?'1900000001.111111':'21',second:slack?'1900000001.222222':'22',failure:(value:boolean)=>{refuse=value;}};
}

for (const platform of ['telegram','slack'] as const) {
  it('FR-ORG-07 '+platform+' · 本人跨话题看不到另一处的准备数和排队数',async t=>{
    const {host,first,second,send,messages,routed,settled,exchange}=await setup(t,platform);
    const gate = host.pauseNextLaunch();
    try {
      await send(first,'run first');
      await waitFor(gate.entered,'第一条正在准备');
      await send(second,'run second');
      for (const [topic,expected] of [
        [first,/^准备中 1 项$/],[second,/^排队中 1 项$/],[undefined,/没有可查询/],
      ] as const) {
        const index=messages.length;
        await send(topic,'status');
        await waitFor(()=>messages.length>index,'任务开始前查询');
        routed(messages.slice(index),topic);
        assert.match(messages[index]!.text.split('\n').at(-1)!,expected);
      }
      assert.equal(host.claude.sessions.length,0);
    } finally { gate.release(); }
    await settled();
    const refs=[];
    for (const topic of [first,second]) {
      const body=(await exchange(topic,'status'))[0]!.text;
      const fields=body.match(/R-[A-F0-9]{10}/g);
      assert.equal(fields?.length,1);
      refs.push(fields[0]);
    }
    assert.notEqual(refs[0],refs[1]);
    assert.equal(host.claude.sessions.length,2);
  });

  it('FR-ORG-07 '+platform+' · 通用隐私提醒仍保留原位置，不带编号、摘要或审批操作',async t=>{
    const {host,first,exchange}=await setup(t,platform,true);
    const incoming=await exchange(first,'run ask-permission');
    assert.ok(incoming.length>=2);
    for (const message of [...incoming,...await exchange(first,'status')]) {
      assert.doesNotMatch(JSON.stringify(message),/ask-permission|R-[A-F0-9]{10}|inline_keyboard|approval:|action_id/);
    }
    assert.deepEqual(host.claude.sessions[0]?.received,['write:ask-permission']);
  });

  it('FR-ORG-07 '+platform+' · 原位置派活、审批、结案和查询，同群其他话题与主区不能替答', async t => {
    const {host,first,second,exchange,send,settled,messages,routed}=await setup(t,platform);
    const incoming=await exchange(first,'run ask-permission');
    const decision=incoming.map(m=>m.blocks?.[1]?.elements?.[0]?.value ??
      m.reply_markup?.inline_keyboard[0]?.[0]?.callback_data).find(Boolean)!;
    assert.ok(decision);
    const ref=incoming.map(m=>m.text.match(/R-[A-F0-9]{10}/)?.[0]).find(Boolean)!;
    assert.ok(ref);
    const worker = host.claude.sessions[0]!;
    assert.deepEqual(worker.received,['write:ask-permission']);
    for (const other of [second,undefined]) {
      assert.doesNotMatch((await exchange(other,'status '+ref))[0]!.text,/R-[A-F0-9]{10}/);
      await exchange(other,decision,true);
      assert.deepEqual(worker.received,['write:ask-permission']);
    }
    assert.ok((await exchange(first,'status'))[0]!.text.includes(ref));
    await exchange(first,decision,true);
    assert.equal(worker.received.length,2);
    const after=messages.length;
    await send(first,decision,true,true);
    await settled();
    assert.equal(messages.length,after);
    worker.finishTurn();
    await waitFor(()=>messages.length>after,'完成消息回到原话题');
    await settled();
    routed(messages.slice(after),first);
    assert.ok((await exchange(first,'status '+ref))[0]!.text.includes(ref));
    assert.equal(worker.received.length,2);
  });

  it('FR-ORG-07 '+platform+' · 话题不可用只报告失败，重启后手动重发仍发原位置', async t => {
    const {host,first,second,exchange,restart,records,messages,failure,binding,settled,routed}=await setup(t,platform);
    const run=await exchange(first,'run return-here');
    const ref=run.map(m=>m.text.match(/R-[A-F0-9]{10}/)?.[0]).find(Boolean)!;
    assert.ok(ref);
    failure(true);
    assert.equal((await exchange(first,'status')).length,1);
    const failed=records().find(row=>row.action==='status' && row.canRetry);
    assert.ok(failed);
    failure(false);
    await restart();
    assert.doesNotMatch((await exchange(second,'status'))[0]!.text,/R-[A-F0-9]{10}/);
    const prior=messages.length;
    await host.call('im.retry',{id:binding.id,expectedRevision:binding.revision,deliveryId:failed.id});
    await settled();
    routed(messages.slice(prior),first);
    assert.ok(messages.at(-1)!.text.includes(ref));
    assert.equal(host.claude.sessions.length,1);
  });
}
