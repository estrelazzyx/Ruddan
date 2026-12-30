import { it } from 'node:test';
import assert from 'node:assert/strict';
import { checkPlatform, type PlatformConfig } from '../index.ts';

const path='/api/im/031e0000-9000-4101-8148-11f5551111aa';
const origin='https://callbacks.example.org';
const telegram:PlatformConfig={platform:'telegram',secret:'verify-this',botToken:'321:local',botUsername:'@Example_bot'};
const discord:PlatformConfig={platform:'discord',appId:'741',publicKey:'a1'.repeat(32),botToken:'fake-token'};
const slack:PlatformConfig={platform:'slack',secret:'secret',botToken:'slack-bot'};
const feishu:PlatformConfig={platform:'feishu',appId:'cli',appSecret:'fake-feishu',token:'vt'};
const dingtalk:PlatformConfig={platform:'dingtalk',appKey:'key',appSecret:'fake-ding',robotCode:'private-code'};
const wecom:PlatformConfig={platform:'wecom',corpId:'corp',corpSecret:'fake-corp',agentId:'3',token:'vt',encodingAesKey:'a'.repeat(43)};
const botInfo={ok:true,result:{id:321,is_bot:true,username:'example_bot'}};
const app={id:'741',verify_key:discord.publicKey!.toUpperCase(),interactions_endpoint_url:origin+path};
function fixture(...responses:unknown[]) {
  const calls:{url:string; init?:RequestInit}[]=[];
  const fetcher:typeof fetch=async(url,init)=>{
    calls.push({url:String(url),init});
    const r=responses.shift();
    if (r instanceof Error) throw r;
    return r instanceof Response ? r : Response.json(r);
  };
  const probe=(config:PlatformConfig,domain?:string)=>checkPlatform(config,{path,origin:domain},{fetch:fetcher});
  return {calls,probe};
}

it('仅向固定平台的身份、授权和回调查询接口发送最少字段，不携带站内数据或回调密钥',async()=>{
  const data:[PlatformConfig,unknown,string,unknown,string?][]=[
    [feishu,{code:0,tenant_access_token:'access',expire:7200},'open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
      {app_id:'cli',app_secret:'fake-feishu'}],
    [dingtalk,{accessToken:'access',expireIn:7200},'api.dingtalk.com/v1.0/oauth2/accessToken',{appKey:'key',appSecret:'fake-ding'}],
    [wecom,{errcode:0,access_token:'access',expires_in:7200},'qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=corp&corpsecret=fake-corp',null],
    [slack,{ok:true,user_id:'U123',bot_id:'B123'},'slack.com/api/auth.test',null,'Bearer slack-bot'],
    [discord,app,'discord.com/api/v10/applications/@me',null,'Bot fake-token'],
  ];
  for (const [cfg,response,endpoint,body,auth] of data) {
    const {calls,probe}=fixture(response);
    const result=await probe(cfg,origin);
    assert.deepEqual(result,{auth:'ok',registration:cfg===discord?'match':'manual',warnings:[]});
    assert.equal(calls.length,1);
    const call=calls[0]!;
    assert.equal(call.url,'https://'+endpoint);
    assert.deepEqual(call.init?.body?JSON.parse(String(call.init.body)):null,body);
    assert.equal(new Headers(call.init?.headers).get('authorization'),auth??null);
    assert.equal(call.init?.redirect,'error');
    assert.equal(call.init?.credentials,'omit');
    assert.equal(call.init?.cache,'no-store');
    assert.equal(call.init?.method,body || cfg===slack?'POST':'GET');
    assert.ok(call.init?.signal);
  }
});

it('Telegram 单独核对别名、域名、路径、更新类别、积压及最近错误时间，结果不含原文',async()=>{
  const data={url:origin+path,pending_update_count:3,last_error_date:1234567890,last_error_message:'not-safe',allowed_updates:['chat_member']};
  const {calls,probe}=fixture({ok:true,result:{...botInfo.result,username:'other',active_usernames:['EXAMPLE_BOT']}},
    {ok:true,result:data});
  assert.deepEqual(await probe(telegram,origin),{auth:'ok',registration:'match',warnings:['messages','buttons','pending'],
    lastErrorAt:1234567890000});
  assert.deepEqual(calls.map(c=>c.url),['getMe','getWebhookInfo'].map(m=>'https://api.telegram.org/bot321:local/'+m));
  assert.ok(calls.every(c=>c.init?.method==='GET' && !c.init.body && c.init.redirect==='error'));
  assert.deepEqual(await fixture(botInfo,{ok:true,result:{url:origin+path,allowed_updates:[]}}).probe(telegram),
    {auth:'ok',registration:'path',warnings:[]});
  assert.deepEqual(await fixture(botInfo,{ok:true,result:{url:''}}).probe({...telegram,botUsername:'different'}),
    {auth:'ok',registration:'missing',warnings:['username']});
  assert.deepEqual((await fixture(botInfo,{ok:true,result:{url:origin+path}}).probe({...telegram,botToken:'1:fake'})).warnings,['identity']);
});

it('Discord 核对应用 ID 和公钥，缺少可选字段不谎称已登记',async()=>{
  assert.deepEqual(await fixture({...app,id:'111',verify_key:'ff'.repeat(32),interactions_endpoint_url:null}).probe(discord,origin),
    {auth:'ok',registration:'missing',warnings:['identity','publicKey']});
  assert.equal((await fixture({id:'741',verify_key:app.verify_key}).probe(discord)).registration,'unknown');
  for (const url of ['https://wrong.example.org'+path,origin+path+'?secret=xxx',origin+path+'#x',
    'https://abc@callbacks.example.org'+path,origin+path+'/',origin+'/api/im/other','http://callbacks.example.org'+path]) {
    const {probe,calls}=fixture({...app,interactions_endpoint_url:url});
    assert.equal((await probe(discord,origin)).registration,'different');
    assert.equal(calls.length,1);
  }
});

it('回调查询失败不能覆盖已确定的凭据状态，Slack 用户令牌标出，平台原始错误绝不穿透',async()=>{
  const out=await fixture(botInfo,new Response('do-not-leak',{status:429})).probe(telegram);
  assert.deepEqual(out,{auth:'ok',registration:'unknown',registrationError:'throttled',warnings:[]});
  assert.deepEqual((await fixture({ok:true,user_id:'U'}).probe(slack)).warnings,['notBot']);
  const cases:[PlatformConfig,unknown,string][]=[
    [slack,{ok:false,error:'token_revoked',detail:'sensitive'},'rejected'],
    [slack,{ok:false,error:'missing_scope'},'forbidden'],
    [slack,{ok:false,error:'ratelimited'},'throttled'],
    [wecom,{errcode:60020,errmsg:'sensitive'},'ip'],
    [wecom,{errcode:40001},'rejected'],[feishu,{code:0,tenant_access_token:'token'},'invalid'],
    [dingtalk,{accessToken:'',expireIn:299},'invalid'],[telegram,{ok:false,error_code:401},'rejected'],
    [discord,new Response(null,{status:403}),'forbidden'],[telegram,new Response(null,{status:502}),'unavailable'],
    [telegram,new Response('<html>error</html>'),'invalid'],[telegram,new Error('321:local'),'network'],
    [telegram,new Response('bad',{headers:{'content-length':'10000000'}}),'invalid'],
  ];
  for (const [cfg,response,fail] of cases) {
    const {probe,calls}=fixture(response);
    assert.deepEqual(await probe(cfg,origin),{auth:fail,registration:'unknown',warnings:[]});
    assert.equal(calls.length,1);
  }
});

it('无效凭据零出站，平台挂起或正文不结束均可中止',async()=>{
  const {calls,probe}=fixture();
  assert.equal((await probe({...telegram,botToken:'https://example.net/other'})).auth,'invalid');
  assert.equal(calls.length,0);
  for(const stalled of [false,true]) {
    const ctrl=new AbortController();
    const result=checkPlatform(telegram,{path},{signal:ctrl.signal,fetch:async()=>{
      if (!stalled) return new Promise<Response>(()=>{});
      return new Response(new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new Uint8Array([32]));}}));
    }});
    await new Promise<void>(resolve=>setImmediate(resolve));
    ctrl.abort();
    assert.equal((await result).auth,'timeout');
  }
});
