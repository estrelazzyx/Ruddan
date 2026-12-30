import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { signSlack, type CallbackRequest } from '@marina/im-gateway';
import { jobHost } from '../../../test/job-host.ts';
import { waitFor } from '../../../test/helpers.ts';

const configs = {
  slack: {secret:'sample',botToken:'local'},
  feishu: {appId:'cli_test',appSecret:'local',token:'vt'},
  telegram: {secret:'sample',botToken:'123:local'},
};

function hook(platform:keyof typeof configs, event:number, msg:number, chat=123, user=17):CallbackRequest {
  const text='ruddan run independent';
  if (platform==='slack') {
    const stamp=String(Math.floor(Date.now()/1000));
    const body=Buffer.from(JSON.stringify({type:'event_callback',event_id:'Ev'+event,
      event:{type:event%2?'app_mention':'message',channel:String(chat),user:String(user),text:'<@U1> '+text,ts:'1234567890.'+msg}}));
    return {body,headers:{'x-slack-request-timestamp':stamp,'x-slack-signature':signSlack(configs.slack.secret,stamp,body)}};
  }
  if (platform==='feishu') return {headers:{},body:Buffer.from(JSON.stringify({
    schema:'2.0',header:{event_type:'im.message.receive_v1',event_id:'evt-'+event,app_id:'cli_test',token:'vt'},
    event:{sender:{sender_id:{open_id:String(user)},sender_type:'user'},
      message:{message_id:'om_'+msg,chat_id:String(chat),message_type:'text',content:JSON.stringify({text})}},
  }))};
  return {headers:{'x-telegram-bot-api-secret-token':configs.telegram.secret},body:Buffer.from(JSON.stringify({
    update_id:event,message:{message_id:msg,from:{id:user},chat:{id:chat},text},
  }))};
}

for (const platform of ['slack','feishu','telegram'] as const) {
  it(platform+' · 同一消息不同事件只派一次，跨重启仍有效，同文新消息和另一会话可分别派活',async t=>{
    const f=await jobHost(t,{imFetch:async url=>{
      if (String(url).endsWith('/internal')) return Response.json({code:0,expire:7200,tenant_access_token:'local'});
      return Response.json(platform==='feishu'?{code:0,data:{message_id:'ok'}}:{ok:true});
    }});
    const {binding}=await f.call('im.save',{commandId:randomUUID(),credentials:configs[platform],binding:{
      name:'local',platform,environmentId:f.app.getStatus().environmentId,projectId:f.repo,driverId:'claude',
      chatIds:['123','124'],senderIds:['17'],approverIds:[],enabled:true,privacy:true,locale:'zh',
    }});
    const send=(event:number,msg:number,chat=123,user=17)=>{
      assert.equal(f.app.ctx.bots.receive(binding.id,hook(platform,event,msg,chat,user)).status,200);
    };
    const settled=()=>waitFor(()=>!f.app.ctx.bots.repo.list('').recent.some(a=>a.state==='queued'||a.state==='working'),'完成派活');
    send(11,123456,123,999);
    send(11,123456);
    send(12,123456);
    await settled();
    assert.equal(f.claude.sessions.length,1);
    await f.restart();
    send(13,123456);
    send(11,123457);
    await settled();
    assert.equal(f.claude.sessions.length,1);
    send(14,123457);
    send(15,123456,124);
    await settled();
    assert.equal(f.claude.sessions.length,3);
    assert.equal(f.app.orchestrator.listThreads().length,3);
    assert.equal(f.app.ctx.bots.repo.list('').recent.filter(a=>a.direction==='in').length,3);
    assert.ok(f.claude.sessions.every(s=>s.received.join('')==='write:independent'));
  });
}
