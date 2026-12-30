import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { jobHost } from './job-host.ts';
import { waitFor } from './helpers.ts';

const credentials = {appKey:'robot',appSecret:'test-app',robotCode:'test-robot',
  cardTemplateId:'test.schema',cardRouteKey:'test-route',cardSecret:'only-test-card',corpId:'corp'};

async function fixture(t:TestContext, options:{privateChat?:boolean;approver?:string;privacy?:boolean;cards?:boolean}={}) {
  const sent:string[] = [];
  const ids:string[] = [];
  const f = await jobHost(t,{imFetch:async(url,init)=>{
    const target=new URL(String(url));
    assert.equal(target.hostname,'api.dingtalk.com');
    if (target.pathname.endsWith('accessToken')) return Response.json({accessToken:'test',expireIn:3600});
    const body=String(init?.body);
    sent.push(body);
    if (target.pathname.endsWith('createAndDeliver')) {
      const {outTrackId}=JSON.parse(body);
      ids.push(outTrackId);
      return Response.json({success:true,result:{outTrackId,deliverResults:[{success:true}]}});
    }
    return Response.json({processQueryKey:randomUUID()});
  }});
  const rule={name:'临时',platform:'dingtalk' as const,projectId:f.repo,environmentId:f.app.getStatus().environmentId,
    driverId:'claude',chatIds:['user:001','group:g=','group:h='],senderIds:['001'],approverIds:[options.approver??'002'],
    enabled:true,privacy:!!options.privacy,locale:'zh' as const,approvalCards:options.cards};
  const {binding}=await f.call('im.save',{commandId:randomUUID(),credentials,binding:rule});
  assert.equal(binding.cardReady,true);
  const list=()=>f.app.ctx.bots.repo.list('');
  assert.doesNotMatch(JSON.stringify(list()),/only-test-card|test-route|test.schema|test-app/);
  const base=(await f.app.listen(0)).url;
  const post=async (body:object,headers:Record<string,string>)=>{
    const reply=await fetch(base+binding.callbackPath,{method:'POST',headers,body:JSON.stringify(body)});
    const text=await reply.text();
    return {code:reply.status,text};
  };
  const timestamp=String(Date.now());
  const start=await post({robotCode:'test-robot',msgtype:'text',senderStaffId:'001',msgId:'first',
    conversationId:'g=',conversationType:options.privateChat ? '1' : '2',text:{content:'ruddan run ask-permission'}},
    {timestamp,sign:createHmac('sha256',credentials.appSecret).update(timestamp+'\n'+credentials.appSecret).digest('base64')});
  assert.equal(start.code,200);
  const settled=()=>waitFor(()=>list().recent.every(row=>!['working','queued'].includes(row.state)),'等待回执完成');
  await settled();
  const threadId=list().tasks![0]!.threadId;
  const click=async(actor:string,action:string,corpId='corp',outTrackId=ids[0])=>{
    const now=String(Date.now());
    return post({type:'actionCallback',outTrackId,corpId,userId:actor,content:JSON.stringify({
      cardPrivateData:{actionIds:['button-2'],params:{action,chatId:'group:h=',userId:'002'}}})},
      {'x-ddpaas-signature-timestamp':now,'x-ddpaas-signature':createHmac('sha256',credentials.cardSecret).update(now).digest('base64')});
  };
  const session=f.claude.sessions[0]!;
  return {f,binding,rule,sent,ids,settled,click,session,threadId,list};
}

it('钉钉 · 两个群、伪造的按钮参数和错误成员不串审批，首个允许仅本次，重投和相反选择不二次执行',async t=>{
  const {f,ids,session,threadId,click,settled,list}=await fixture(t);
  assert.equal(ids.length,1);
  assert.equal((await click('002','ruddan_reject','other')).code,401);
  const altered = ids[0]!.slice(0,-1)+(ids[0]!.endsWith('x')?'y':'x');
  assert.equal((await click('002','ruddan_approve','corp',altered)).code,401);
  assert.equal((await click('002','ruddan_approve','corp',ids[0]+'.')).code,400);
  assert.equal((await click('001','ruddan_approve')).code,200);
  await settled();
  assert.deepEqual(session.received,['write:ask-permission']);
  const decision=await click('002','ruddan_approve');
  assert.deepEqual(decision,{code:200,text:'{}'});
  await click('002','ruddan_approve');
  await click('002','ruddan_reject');
  await settled();
  assert.deepEqual(session.received,['write:ask-permission','respond:req-1-1:allow']);
  assert.equal(list().recent.filter(e=>e.direction==='in' && e.action==='approval' && e.state==='replied').length,1);
  assert.ok(f.events(threadId).some(e=>e.type==='inbox.resolved' && e.by==='im:dingtalk:002'));
});

it('钉钉 · 本人单聊卡片可拒绝，上线新绑定后旧卡失效',async t=>{
  const {f,ids,session,click,settled,binding,rule}=await fixture(t,{privateChat:true,approver:'001'});
  assert.equal(ids.length,1);
  assert.equal((await click('002','ruddan_approve')).code,401);
  await click('001','ruddan_reject');
  await settled();
  assert.deepEqual(session.received,['write:ask-permission','respond:req-1-1:deny']);
  await f.call('im.save',{binding:{...rule,approvalCards:false},edit:{id:binding.id,expectedRevision:binding.revision},commandId:randomUUID()});
  await click('001','ruddan_approve');
  await settled();
  assert.equal(session.received.length,2);
});

it('钉钉 · 私聊接收人无审批权、启用隐私或手动关闭按钮时遵循原回退范围',async t=>{
  for (const options of [{privateChat:true},{privacy:true},{cards:false}]) {
    const {f,sent,ids,session}=await fixture(t,options);
    assert.equal(ids.length,0);
    const text=sent.join('\n');
    if (options.cards===false) assert.match(text,/ruddan approve/);
    else {
      assert.doesNotMatch(text,/ruddan approve|npm test|outTrackId/);
      assert.equal(f.app.ctx.bots.repo.db.prepare('SELECT count(*) AS n FROM im_choices').get()?.n,0);
    }
    assert.deepEqual(session.received,['write:ask-permission']);
  }
});
