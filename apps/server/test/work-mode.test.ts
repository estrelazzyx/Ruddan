import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import type { RpcParams } from '@marina/contracts';
import { jobHost } from './job-host.ts';
import { waitFor } from './helpers.ts';
import { local } from './provider-fixture.ts';

type Host = Awaited<ReturnType<typeof jobHost>>;
const api = (host: Host, threadId: string) => {
  const get = async () => (await host.call('thread.get', {threadId})).work;
  const send = (text: string, options: Partial<RpcParams<'thread.send'>> = {}) =>
    host.call('thread.send', { threadId, clientMessageId:randomUUID(), text, ...options });
  const done = async () => {
    await waitFor(() => host.app.orchestrator.getThread(threadId)?.status === 'idle', '等待本轮结束');
  };
  const goal = (action: RpcParams<'thread.goal'>['action'], version: string, commandId: string = randomUUID()) =>
    host.call('thread.goal', {threadId, expectedVersion:version, action, commandId});
  return { get, send, done, goal };
};

it('目标按对话保存，重启后仍生效，暂停、恢复、完成、清除和回执均按版本校验', async t => {
  const host = await jobHost(t);
  const id = (await host.create()).id;
  const other = (await host.create()).id;
  const {get, send, done, goal} = api(host,id);
  await send('交付一个离线编辑器', {workMode:'goal', clientMessageId:'pin'});
  await done();
  assert.equal((await get())?.goal?.text,'交付一个离线编辑器');
  assert.equal(await api(host,other).get(),undefined);
  assert.match(host.claude.sessions[0]!.received[0]!,/Conversation goal/);
  assert.equal(host.events(id).find(e => e.type==='user.message')?.text,'交付一个离线编辑器');
  await host.restart();
  assert.equal((await get())?.goal?.state,'active');
  await send('优先做保存');
  await done();
  const session=host.claude.sessions.at(-1)!;
  assert.match(session.received.at(-1)!,/交付一个离线编辑器/);
  await goal('pause','pin','pause');
  await goal('pause','pin','pause');
  await assert.rejects(goal('finish','pin'),/目标/);
  await send('单独说明当前改动');
  await done();
  assert.equal(session.received.at(-1),'write:单独说明当前改动');
  await goal('resume','pause','resume');
  await send('继续');
  await done();
  assert.match(session.received.at(-1)!,/交付一个离线编辑器/);
  await goal('finish','resume','finish');
  assert.equal((await get())?.goal?.state,'completed');
  await goal('clear','finish');
  assert.equal(await get(),undefined);
});

it('原生计划只在用户执行时转入普通回合，拒绝旧计划和重复执行，不夹带迟到的文字', async t => {
  const host = await jobHost(t,{},['claude']);
  const threadId=(await host.create()).id;
  const {get,send,done}=api(host,threadId);
  await send('计划 A',{workMode:'plan',clientMessageId:'first'});
  await done();
  assert.deepEqual((await get())?.plan,{id:'first',state:'ready',body:'计划 A'});
  const session=host.claude.sessions[0]!;
  assert.deepEqual(session.planFlags,[true]);
  await assert.rejects(send('执行'),/计划/);
  await send('改为计划 B',{workMode:'plan',clientMessageId:'second'});
  await done();
  session.report({type:'text.delta',text:'不应包含迟到文本'});
  await assert.rejects(send('执行',{approvedPlan:'first'}),/计划/);
  assert.deepEqual(session.planFlags,[true,true]);
  const approval = {approvedPlan:'second',clientMessageId:'explicit'};
  await send('执行',approval);
  await send('执行',approval);
  await done();
  await assert.rejects(send('执行',{approvedPlan:'second'}),/计划/);
  assert.deepEqual(session.planFlags,[true,true,false]);
  assert.match(session.received.at(-1)!,/User-approved plan[\s\S]+改为计划 B/);
  assert.doesNotMatch(session.received.at(-1)!,/计划 A|迟到/);
  assert.equal(await get(),undefined);
  assert.equal(host.events(threadId).filter(e=>e.type==='user.message').length,3);
});

it('计划期间权限收紧，原生退出计划经允许即消费，拒绝不自动执行',async t=>{
  const host=await jobHost(t,{},['claude']);
  const threadId=(await host.create()).id;
  const {get,send,done}=api(host,threadId);
  await host.call('thread.setMode',{threadId,mode:'autoAcceptEdits'});
  const status=()=>host.app.orchestrator.getThread(threadId)?.status;
  for (const allow of [false,true]) {
    await send('hang',{workMode:'plan'});
    await waitFor(()=>host.claude.sessions.at(-1)?.received.at(-1)==='write:hang','计划启动');
    const session=host.claude.sessions.at(-1)!;
    const requestId=randomUUID();
    session.report({type:'permission.request',requestId,kind:'fileEdit',toolName:'ExitPlanMode',
      summary:'确认执行计划',options:[{id:'allow',label:'允许'},{id:'deny',label:'拒绝'}],
      optionOutcomes:null});
    await waitFor(()=>status()==='waiting','计划必须等人工批准');
    assert.equal((await get())?.plan?.state,'writing');
    await assert.rejects(host.call('thread.setMode',{threadId,mode:'fullAccess'}));
    await host.call('thread.respond',{threadId,requestId,response:{optionId:allow?'allow':'deny'}});
    session.finishTurn();
    await done();
    assert.equal((await get())?.plan?.state,allow?undefined:'clarify');
  }
});

it('不支持的模式、单线程访客、排队、越界目标和全权限 Claude 不会静默降级执行',async t=>{
  const host=await jobHost(t,{},['codex']);
  const threadId=(await host.create()).id;
  const {get,send}=api(host,threadId);
  await assert.rejects(send('计划',{workMode:'plan'}),/计划/);
  await assert.rejects(send('过'.repeat(4097),{workMode:'goal'}),/4096/);
  await assert.rejects(send('计划',{workMode:'plan',followUp:'queue'}));
  await assert.rejects(host.raw('thread.send',{threadId,workMode:'autoplay',text:'不执行'}));
  await assert.rejects(host.raw('thread.send',{threadId,workMode:'goal',text:'不执行'},{...local,restrictToThread:threadId}));
  assert.equal(await get(),undefined);
  assert.equal(host.claude.sessions.length,0);
});

it('全权限 Claude 需要先切回监督权限，中断计划后普通聊天不受影响',async t=>{
  const host=await jobHost(t,{},['claude']);
  const threadId=(await host.create()).id;
  const {get,send,done}=api(host,threadId);
  await host.call('thread.setMode',{threadId,mode:'fullAccess'});
  await assert.rejects(send('计划',{workMode:'plan'}),/监督/);
  await host.call('thread.setMode',{threadId,mode:'supervised'});
  await send('hang',{workMode:'plan'});
  await waitFor(()=>host.claude.sessions[0]?.received.length===1,'等待计划启动');
  await host.call('thread.stop',{threadId});
  await done();
  assert.equal(await get(),undefined);
  await send('普通消息');
  await done();
  assert.equal(host.claude.sessions.at(-1)?.received.at(-1),'write:普通消息');
});

it('FR-THR-11 · 区分计划和澄清问题，只附上提供方明确完成的方案正文',async t=>{
  const host=await jobHost(t,{},['codex']);
  const threadId=(await host.call('thread.create',{title:'规划',projectRoot:host.repo,worktree:'root',
    driverId:'codex',command:['codex']})).thread.id;
  const {get,send,done}=api(host,threadId);
  await send('要兼容哪些浏览器？',{workMode:'plan',clientMessageId:'need-input'});
  await done();
  assert.deepEqual((await get())?.plan,{id:'need-input',state:'clarify'});
  await assert.rejects(send('执行',{approvedPlan:'need-input'}),/计划/);
  await send('hang',{workMode:'plan',clientMessageId:'native'});
  const session=host.codex.sessions[0]!;
  await waitFor(()=>session.received.length===2,'准备生成计划');
  session.report({type:'text.delta',text:'准备读取文件'});
  session.report({type:'text.delta',text:'一、检查版本',plan:true});
  session.report({type:'text.delta',text:'二、分别验证',plan:true});
  session.finishTurn();
  await done();
  assert.equal((await get())?.plan?.body,'一、检查版本\n\n二、分别验证');
  await host.restart();
  assert.equal((await get())?.plan?.body,'一、检查版本\n\n二、分别验证');
  await send('执行',{approvedPlan:'native'});
  await done();
  const executed=host.codex.sessions.at(-1)!.received[0]!;
  assert.match(executed,/一、检查版本\n\n二、分别验证/);
  assert.doesNotMatch(executed,/准备读取文件|hang|浏览器/);
});

it('切换时空会话不转交旧目标，直接跨厂商切到计划仅生成计划',async t=>{
  const f=await jobHost(t,{},['claude','codex']);
  const threadId=(await f.create()).id;
  const {get,send,done}=api(f,threadId);
  await send('保留原会话的目标',{workMode:'goal'}); await done();
  const target={driverId:'codex', instanceId:null, model:null, history:'fresh' as const,maxChars:8192};
  const view=await f.call('thread.previewSwitch',{threadId,target});
  assert.equal(view.history,'none');
  assert.equal(view.supportsPlan,true);
  await f.call('thread.switchProvider',{threadId,target,expectedVersion:view.version,clientMessageId:randomUUID(),
    text:'开始新计划', workMode:'plan'});
  await done();
  assert.equal((await get())?.goal,undefined);
  assert.deepEqual(f.codex.sessions[0]!.planFlags,[true]);
  assert.deepEqual(f.codex.sessions[0]!.received,['write:开始新计划']);
  await send('重新对话',{workMode:'chat'}); await done();
  assert.equal(await get(),undefined);
});

for (const [name, params] of [
  ['目标程序不能计划', {workMode:'plan', text:'不要送出'}],
  ['目标过长', {workMode:'goal', text:'甲'.repeat(4097)}],
  ['引用找不到', {mentions:['missing-thread'],text:'处理引用'}],
] as const) {
  it('FR-PRV-08 · 切换预检不通过时保留原会话和目标 · '+name, async t=>{
    const host=await jobHost(t, {}, ['claude']);
    const threadId=(await host.create()).id;
    const {get,send,done}=api(host,threadId);
    await send('继续当前计划前先整理反馈',{workMode:'goal'});
    await done();
    const saved=await get();
    const before=host.events(threadId);
    const source=host.claude.sessions[0]!;
    assert.ok(source.alive);
    const target={driverId:'codex',instanceId:null,model:null,history:'auto' as const,maxChars:8192};
    const preview=await host.call('thread.previewSwitch',{threadId,target});
    await assert.rejects(host.raw('thread.switchProvider',{threadId,target,expectedVersion:preview.version,
      clientMessageId:randomUUID(),...params}),/计划|4096|引用|线程|对话/);
    assert.equal(source.alive,true,'不能提前关闭仍可继续的会话');
    assert.equal(host.codex.sessions.length,0);
    assert.deepEqual(await get(),saved);
    assert.deepEqual(host.events(threadId),before);
    await send('接着做原来的事');
    await done();
    assert.equal(host.claude.sessions.length,1);
    assert.match(source.received.at(-1)!,/继续当前计划前先整理反馈/);
  });
}

it('DP-3 · 完全访问切换只采信目标驱动声明的原生计划权限', async t => {
  const f=await jobHost(t,{},['claude','codex']);
  const threadId=(await f.create()).id;
  const {send,done}=api(f,threadId);
  await f.call('thread.setMode',{threadId,mode:'fullAccess'});
  await send('先在本地确认'); await done();
  const target={driverId:'codex',instanceId:null,model:null,history:'auto' as const,maxChars:8192};
  const forward=await f.call('thread.previewSwitch',{threadId,target});
  assert.equal(forward.mode,'fullAccess');
  assert.equal(forward.supportsPlan,true);
  await f.call('thread.switchProvider',{threadId,target,expectedVersion:forward.version,clientMessageId:randomUUID(),text:'继续'});
  await done();
  const back={...target,driverId:'claude'};
  const reverse=await f.call('thread.previewSwitch',{threadId,target:back});
  assert.equal(reverse.mode,'fullAccess');
  assert.equal(reverse.supportsPlan,false);
  const clientMessageId=randomUUID();
  await assert.rejects(f.call('thread.switchProvider',{threadId,target:back,expectedVersion:reverse.version,
    workMode:'plan',text:'计划',clientMessageId}),/监督/);
  assert.ok(f.codex.sessions[0]?.alive);
  assert.equal(f.claude.sessions.length,1);
  await f.call('thread.switchProvider',{threadId,target:back,expectedVersion:reverse.version,
    workMode:'chat',text:'继续聊天',clientMessageId:randomUUID()});
  await done();
  assert.match(f.claude.sessions[1]!.received[0]!, /继续聊天/);
});
