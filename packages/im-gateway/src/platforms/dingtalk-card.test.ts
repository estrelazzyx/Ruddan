import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { it } from 'node:test';
import { receivePlatform, sendPlatform, validatePlatformConfig, type PlatformConfig } from '../index.ts';

const base = { platform:'dingtalk', appKey:'app', appSecret:'app-test-only', robotCode:'robot' } as const;
const installed = { cardTemplateId:'demo-42.schema', cardRouteKey:'qa1', cardSecret:'demo-card-secret', corpId:'ding-b' };
const config: PlatformConfig = { ...base, ...installed };
const approval = {text:'允许执行「测试」？', chatId:'group:cid+/=',approvalId:'op_bgh_123'};

function outlet(ack?:object) {
  const posts:{url:string; body:Record<string,any>}[] = [];
  const request: typeof fetch = async (url,init)=>{
    assert.equal(init?.redirect,'error');
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith('/oauth2/accessToken')) return Response.json({accessToken:'only-for-tests',expireIn:500});
    assert.equal(new Headers(init?.headers).get('x-acs-dingtalk-access-token'),'only-for-tests');
    posts.push({url:String(url),body});
    return Response.json(ack ?? {success:true,result:{outTrackId:body.outTrackId,deliverResults:[{success:true}]},processQueryKey:'qa'});
  };
  return {posts, options:{fetch:request}};
}

it('钉钉 · 卡片四项为一组，普通机器人仍可只用原有三项',()=>{
  assert.deepEqual(validatePlatformConfig(base),[]);
  assert.deepEqual(validatePlatformConfig(config),[]);
  for (const key of Object.keys(installed)) {
    assert.deepEqual(validatePlatformConfig({...config,[key]:''}),[key]);
  }
  assert.deepEqual(validatePlatformConfig({...config,cardRouteKey:'space space'}),['cardRouteKey']);
});

it('钉钉 · 群、单聊只投放一次，卡片中不含回调密钥或可转发的审批按钮',async()=>{
  const {posts,options}=outlet();
  await sendPlatform(config,approval,options);
  await sendPlatform(config,{...approval,chatId:'user:003',locale:'en'},options);
  await sendPlatform(config,approval,options);
  assert.equal(posts.length,3);
  const [g,d,retry]=posts.map(p=>p.body);
  assert.ok(g && d && retry);
  assert.equal(posts[0]?.url,'https://api.dingtalk.com/v1.0/card/instances/createAndDeliver');
  assert.equal(g.openSpaceId,'dtv1.card//IM_GROUP.cid+/=');
  assert.deepEqual(g.imGroupOpenDeliverModel,{robotCode:'robot'});
  assert.equal(g.imGroupOpenSpaceModel.supportForward,false);
  assert.equal(g.userIdType,1);
  assert.equal(g.callbackType,'HTTP');
  assert.equal(g.callbackRouteKey,installed.cardRouteKey);
  assert.equal(g.cardTemplateId,installed.cardTemplateId);
  assert.equal(g.cardData.cardParamMap.detail,approval.text);
  assert.equal(d.openSpaceId,'dtv1.card//IM_ROBOT.003');
  assert.equal(d.imRobotOpenSpaceModel.supportForward,false);
  assert.equal(d.cardData.cardParamMap.approveLabel,'Allow once');
  assert.equal(g.outTrackId,retry.outTrackId);
  assert.notEqual(g.outTrackId,d.outTrackId);
  assert.doesNotMatch(JSON.stringify(posts),/demo-card-secret|app-test-only|ruddan approve/);
  await assert.rejects(sendPlatform(config,{...approval,chatId:'user:001;IM_ROBOT.002'},options));
  assert.equal(posts.length,3);
});

it('钉钉 · 明确关闭使用文字，隐私、双向控制符和过长内容不发按钮与审批口令',async()=>{
  const {posts,options}=outlet();
  await sendPlatform(config,{...approval,approvalCards:false},options);
  assert.match(posts[0]!.body.msgParam,/ruddan approve op_bgh_123/);
  for (const update of [{privacy:true},{text:'X\u202e'},{text:'x'.repeat(16000)}]) {
    await sendPlatform(config,{...approval,...update},options);
    const out=posts.at(-1)!;
    assert.match(out.url,/groupMessages/);
    assert.doesNotMatch(JSON.stringify(out),/ruddan approve|op_bgh|outTrackId|\u202e/);
  }
});

it('钉钉 · 区分拒收与无法核对的卡片回执，不再发一份文字审批',async()=>{
  for (const [ack,outcome] of [
    [{success:false},'failed'],[{success:true,result:{deliverResults:[{success:false}]}},'failed'],
    [{success:true},'uncertain'],[{success:true,result:{outTrackId:'wrong',deliverResults:[{success:true}] }},'uncertain'],
  ] as const) {
    const {posts,options}=outlet(ack);
    await assert.rejects(sendPlatform(config,approval,options),{outcome});
    assert.equal(posts.length,1);
  }
});

it('钉钉 · 与消息签名分离，回调核对企业、白名单会话、点击者和单个动作，重投标识稳定',async()=>{
  const {posts,options}=outlet();
  await sendPlatform(config,approval,options);
  await sendPlatform(config,{...approval,chatId:'user:003'},options);
  const now=Date.now(), stamp=String(now);
  const sign=(s:string)=>createHmac('sha256',installed.cardSecret).update(s).digest('base64');
  const headers={'X-Ddpaas-Signature-Timestamp':stamp,'X-DDPAAS-SIGNATURE':sign(stamp)};
  const content=(ids:string[],action?:string)=>JSON.stringify({cardPrivateData:{actionIds:ids,params:{action,chatId:'other'}}});
  const body={type:'actionCallback',corpId:'ding-b',userId:'003',outTrackId:posts[0]!.body.outTrackId,content:content(['button1'],'ruddan_approve')};
  const read=(override:object={},extra:Record<string,string>={},chatIds=[approval.chatId,'user:003'])=>
    receivePlatform(config,{headers:{...headers,...extra},body:Buffer.from(JSON.stringify({...body,...override}))},{now,chatIds});
  const first=read();
  assert.ok(first.ok);
  assert.equal(first.event.chatId,approval.chatId);
  assert.equal(first.event.userId,'003');
  assert.equal(first.event.text,'approval:op_bgh_123:approve');
  assert.deepEqual(first,read());
  const reject=read({content:content(['ruddan_reject'])});
  assert.ok(reject.ok);
  assert.equal(reject.event.text,'approval:op_bgh_123:reject');
  assert.notEqual(reject.event.eventId,first.event.eventId);
  const dm=read({outTrackId:posts[1]!.body.outTrackId});
  assert.ok(dm.ok);
  assert.equal(dm.event.chatId,'user:003');
  const past=String(now-300_001);
  for (const bad of [
    read({},{'X-Ddpaas-Signature-Timestamp':past,'X-DDPAAS-SIGNATURE':sign(past)}),
    read({},{'X-DDPAAS-SIGNATURE':'bad'}),read({},{sign:'ordinary'}),
    read({corpId:'other'}),read({outTrackId:body.outTrackId+'x'}),
    read({outTrackId:posts[1]!.body.outTrackId,userId:'other'}),read({},{},['group:other']),
    read({content:content(['ruddan_approve','ruddan_reject'])}),read({content:content(['ruddan_approve'],'ruddan_reject')}),
    read({content:content(['unconfigured'])}),read({content:'[]'}),
  ]) assert.equal(bad.ok,false);
});
