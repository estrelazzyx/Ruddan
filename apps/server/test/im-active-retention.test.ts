import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { HISTORY_WINDOW } from '../src/im/retention.ts';
import { jobHost } from './job-host.ts';
import { waitFor } from './helpers.ts';

async function fixture(t:TestContext, prompt='hang') {
  const sent:string[]=[];
  const f=await jobHost(t,{imFetch:async(_url,init)=>{
    sent.push(JSON.parse(String(init!.body)).text);
    return Response.json({ok:true});
  }});
  const credentials={secret:'test_header_for_clock',botToken:'123:mock_for_clock'};
  const rule={environmentId:f.app.getStatus().environmentId,name:'长期任务',platform:'telegram' as const,driverId:'claude',
    projectId:f.repo,chatIds:['123'],senderIds:['17'],approverIds:['25'],enabled:true,locale:'zh' as const,privacy:false};
  const {binding}=await f.call('im.save',{binding:rule,credentials,commandId:randomUUID()});
  const bots=()=>f.app.ctx.bots;
  const post=(event=1,message=1,cmd='run '+prompt)=>{
    assert.equal(bots().receive(binding.id,{headers:{'x-telegram-bot-api-secret-token':credentials.secret},
      body:Buffer.from(JSON.stringify({update_id:event,message:{message_id:message,from:{id:17},chat:{id:123},text:'ruddan '+cmd}}))}).status,200);
  };
  const list=()=>bots().repo.list('');
  const idle=()=>waitFor(()=>!list().recent.some(r=>r.state==='queued'||r.state==='working'),'收发完成');
  const writes=()=>f.claude.sessions.flatMap(s=>s.received);
  const db=()=>bots().repo.db;
  const count=()=>Number(db().prepare('SELECT count(*) AS n FROM im_run_guards').get()?.n);
  post();
  await waitFor(()=>writes().length===1 && list().tasks?.[0]?.state===(prompt==='hang'?'running':'approval'),'首轮仍在进行');
  await idle();
  const original=list().tasks![0]!;
  const remove=()=>f.call('im.remove',{id:binding.id,expectedRevision:binding.revision});
  const end=async()=>{
    f.claude.sessions[0]!.finishTurn();
    await waitFor(()=>list().bindings[0]?.activeJobs===0,'长任务结束');
    await idle();
  };
  return {f,post,sent,list,db,idle,writes,original,remove,count,end};
}

for (const prompt of ['hang','ask-permission']) {
  it('FR-ORG-07/13 · 历史已清理，原事件及同一来源的新事件都不重复派活 · '+prompt,async t=>{
    const {f,post,sent,list,db,idle,writes,original,remove,count}=await fixture(t,prompt);
    const latest=Math.max(...list().recent.map(r=>r.at));
    t.mock.method(f.app.orchestrator,'now',()=>latest+HISTORY_WINDOW+1);
    assert.deepEqual(list().recent,[]);
    assert.equal(list().bindings[0]?.lastReceivedAt,null);
    assert.equal(list().bindings[0]?.lastDeliveredAt,null);
    assert.equal(db().prepare('SELECT 1 FROM im_inputs').get(),undefined);
    assert.equal(db().prepare('SELECT 1 FROM im_choices').get(),undefined);
    post(); post(2); await idle();
    assert.deepEqual(writes(),['write:'+prompt]);
    assert.equal(f.app.orchestrator.listThreads().length,1);
    assert.deepEqual(list().tasks,[original]);
    assert.equal(list().bindings[0]?.activeJobs,1);
    assert.deepEqual(list().recent,[]);
    post(3,3,'status'); await idle();
    assert.ok(sent.at(-1)?.includes('没有可查询'));
    assert.equal(count(),1);
    await remove();
    assert.equal(count(),0);
  });
}

for (const step of ['finish','restart','late-cleanup'] as const) {
  it('FR-ORG-07/10 · 跨过七天后完成或重启，迟到投递不新建对话，摘要按时清除 · '+step,async t=>{
    const {f,db,post,list,idle,writes,count,end}=await fixture(t);
    // 只调整临时库中的原接收时刻。重启后不依赖当前进程的模拟时钟。
    db().prepare('UPDATE im_inputs SET at=at-?').run(HISTORY_WINDOW+1000);
    if (step!=='late-cleanup') list();
    if (step!=='restart') await end();
    await f.restart();
    post(); post(2); await idle();
    assert.deepEqual(writes(),['write:hang']);
    assert.equal(f.app.orchestrator.listThreads().length,1);
    assert.equal(list().bindings[0]?.activeJobs,0);
    assert.deepEqual(list().tasks,[]);
    assert.equal(count(),1);
    const at=Number(db().prepare('SELECT ended FROM im_run_guards').get()?.ended);
    assert.ok(at>0);
    let now=at+HISTORY_WINDOW;
    t.mock.method(f.app.orchestrator,'now',()=>now);
    list();assert.equal(count(),1);
    now++;list();assert.equal(count(),0);
  });
}

it('FR-ORG-07 · 同一人另发相同内容仍可新建任务，短任务不延长留存',async t=>{
  const {f,post,list,writes,end,count}=await fixture(t);
  await end();
  let now=Math.max(...list().recent.map(row=>row.at))+HISTORY_WINDOW+1;
  t.mock.method(f.app.orchestrator,'now',()=>now);
  assert.deepEqual(list().recent,[]);
  assert.equal(count(),0);
  post(2,2);
  await waitFor(()=>writes().length===2,'不同消息均执行');
  now+=HISTORY_WINDOW+1000;
  list();
  post(3,3);
  await waitFor(()=>writes().length===3,'在途时同文新任务');
  assert.equal(count(),1);
  assert.equal(f.app.orchestrator.listThreads().length,3);
});

it('FR-ORG-07 · 从旧库恢复跨期活动任务，旧事件不会重新派活',async t=>{
  const {f,db,post,list,idle,writes,count}=await fixture(t);
  // 还原没有派活摘要表的第三版收件库。只调整临时库，保留原有的真实事件和任务。
  db().exec("DROP TABLE im_run_guards; UPDATE schema_modules SET version=3 WHERE name='im-bots'");
  db().prepare('UPDATE im_inputs SET at=at-?').run(HISTORY_WINDOW+1000);
  await f.restart();
  assert.equal(count(),1);
  post();post(2);await idle();
  assert.deepEqual(writes(),['write:hang']);
  assert.equal(f.app.orchestrator.listThreads().length,1);
  assert.deepEqual(list().tasks,[]);
  assert.equal(db().prepare('SELECT 1 FROM im_inputs').get(),undefined);
  await f.restart();
  post();await idle();
  assert.deepEqual(writes(),['write:hang']);
});

it('FR-ORG-07/13 · 摘要写盘失败时保留原始防重依据，恢复后清除已过期的记录',async t=>{
  const {db,post,list,idle,writes,count}=await fixture(t);
  db().prepare('UPDATE im_inputs SET at=at-?').run(HISTORY_WINDOW+1000);
  db().exec(`CREATE TEMP TRIGGER fail_once BEFORE DELETE ON im_inputs
    BEGIN SELECT RAISE(ABORT,'模拟清理中断'); END`);
  assert.throws(list,/模拟清理中断/);
  assert.equal(count(),0);
  assert.ok(db().prepare("SELECT 1 FROM im_inputs WHERE action='run' AND content IS NULL").get());
  db().exec('DROP TRIGGER fail_once');
  list();
  assert.equal(count(),1);
  post();post(2);await idle();
  assert.deepEqual(writes(),['write:hang']);
  assert.equal(db().prepare('SELECT 1 FROM im_inputs').get(),undefined);
});
