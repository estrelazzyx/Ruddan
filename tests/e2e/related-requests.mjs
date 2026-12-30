// 对话右栏和手机抽屉使用真实服务。两个测试程序故意给出相同的请求标识。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createApp } from '../../apps/server/src/app.ts';
import { makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { FakeAdapter, FAKE_CAPABILITIES } from '../../apps/server/test/fake-adapter.ts';
import { createLiveTransport } from '../../apps/web/src/lib/live-transport.ts';
import { temporary } from '../../evals/perf/host.mjs';
import { chrome, until } from './chrome.mjs';
import { pairDevice, verifyWidth } from './cross-environment-inbox.mjs';
import { form, val, go, choose } from './chat-workspace-helpers.mjs';

const {values} = parseArgs({options:{dist:{type:'string'},screenshots:{type:'string'}}});
const agent=id=>Object.assign(new FakeAdapter(),{id,capabilities:{...FAKE_CAPABILITIES,
  permissionModes:['supervised'],supportsModelSelection:true}});
const reveal='[data-related-pending]';
const request='[data-related-card]';
const approval=request+' .m-request__options';
const feedback=request+' .m-request__feedback input';
const side='[data-side-input]';
const selectChild='[data-child-switch]';
const note='工作区里的主对话草稿';
const text='先在手机上核对再回复';
const href=(id,key,target)=>'/threads/'+id+'?'+key+'='+target;
const present=(p,s)=>p.evaluate(q=>!!document.querySelector(q),s);
const received=s=>s.received.filter(x=>x.startsWith('respond:'));
async function shot(p,name){
  await verifyWidth(p);
  const dims=await p.evaluate(()=>[...document.querySelectorAll('.m-related,.m-request,[data-related-card],.m-task-reader,.m-request__feedback,.m-side-chat')]
    .filter(n=>n.clientWidth&&n.scrollWidth>n.clientWidth+1).map(n=>[n.className,n.clientWidth,n.scrollWidth]));
  assert.deepEqual(dims,[]);
  if(values.screenshots)writeFileSync(join(values.screenshots,name+'.png'),await p.screenshot());
  console.log(JSON.stringify({name,overflow:false}));
}
async function open(p,kind){
  await p.visible(reveal+'[data-related-pending='+kind+']');
  await p.click(reveal);
  await p.visible(request);
  await p.wait(()=>document.querySelector('[data-related-card]')?.innerText.includes(
    document.querySelector('[data-related-card] .m-request--approval')?'运行 npm test':'用哪个方案'),'当前待办的原始说明');
}
await temporary(async dir=>{
  if(values.screenshots)mkdirSync(values.screenshots,{recursive:true});
  const claude=agent('claude'),codex=agent('codex');
  const app=createApp({dataDir:join(dir,'db'),staticDir:resolve(values.dist??'apps/web/dist'),knownBinaries:[],
    idleReclaim:false,remoteBind:'127.0.0.1',remotePort:0,adapters:new Map([['claude',claude],['codex',codex]])});
  const browser=chrome(dir);
  let admin,page;
  try{
    const {url}=await app.listen(0);
    const remote=await app.remote.listen();
    admin=createLiveTransport({url:url.replace('http:','ws:')+'/rpc'});
    const root=realpathSync(makeRepo(dir,'主子消息'));
    const {thread:parent}=await admin.call('thread.create',{title:'父对话',driverId:'codex',command:['codex'],mode:'supervised',projectRoot:root});
    const threadId=parent.id;
    const start=async(driverId,prompt)=>(await admin.call('delegation.create',{threadId,driverId,title:'同名检查',prompt,commandId:randomUUID()})).task;
    const a=await start('claude','ask-permission'), b=await start('codex','ask-question');
    const child=a.childThreadId, sibling=b.childThreadId;
    const inbox=async()=>(await admin.call('inbox.list',{includeSnoozed:true})).items;
    await until(async()=> (await inbox()).filter(i=>i.threadId===child||i.threadId===sibling).length===2,'两位智能体均已等待');
    const initial=await inbox();
    const matching=initial.filter(i=>i.threadId===child||i.threadId===sibling);
    assert.notEqual(matching[0].id,matching[1].id);
    assert.equal(matching[0].requestId,matching[1].requestId);
    const primary=claude.sessions.at(-1),secondary=codex.sessions.at(-1);
    const path=href(threadId,'child',child);
    page=await browser.page(url+'/#'+path,false,{width:1280,height:810});
    page.width=1280;
    await page.visible('[data-task-reader] [data-related-log="'+child+'"]');
    await page.fill(form,note);
    await open(page,'approval');
    assert.equal(await page.evaluate(s=>document.querySelector(s).innerText.includes('用哪个方案'),request),false);
    assert.deepEqual(received(primary),[]);
    await shot(page,'1280-child-approval');
    const viewer=await browser.page('http://127.0.0.1:'+remote.port+'/#'+path,true,{width:375,height:780});
    viewer.width=375;
    await pairDevice(viewer,{admin},'.m-join','viewer');
    await viewer.visible('[data-related-log="'+child+'"]');
    await open(viewer,'approval');
    assert.equal(await present(viewer,request+' .m-request button, '+request+' input'),false);
    await shot(viewer,'375-child-readonly');
    await page.activate();
    await choose(page,selectChild,sibling);
    await open(page,'question');
    await page.fill(feedback,text);
    await choose(page,selectChild,child);
    await page.visible('[data-related-log="'+child+'"]');
    assert.equal(await present(page,request),false);
    await open(page,'approval');
    assert.equal(await val(page,feedback),'');
    await page.click(approval+' button:nth-child(2)');
    await until(()=>received(primary).length===1,'拒绝只交给第一位');
    await viewer.wait(()=>!document.querySelector('[data-related-card]'),'只读端同步');
    assert.match(received(primary)[0],/:deny$/);
    assert.deepEqual(received(secondary),[]);
    await choose(page,selectChild,sibling);
    await open(page,'question');
    assert.equal(await val(page,feedback),text);
    await page.click(request+' .m-request__feedback button:enabled');
    await until(()=>received(secondary).length===1,'回复只交给第二位');
    assert.ok(received(secondary)[0].endsWith(':'+text));
    assert.equal(await val(page,form),note);
    assert.equal(await page.evaluate(()=>location.hash),'#'+href(threadId,'child',sibling));
    assert.equal((await admin.call('delegation.list',{threadId})).messages.length,0);
    primary.finishTurn();secondary.finishTurn();
    const {thread:aside}=await admin.call('thread.createSide',{threadId,title:'同名检查',driverId:'codex',instanceId:null,model:parent.model,effort:parent.effort??null,commandId:randomUUID()});
    await admin.call('thread.send',{threadId:aside.id,text:'ask-permission',clientMessageId:randomUUID()});
    const pathSide=href(threadId,'side',aside.id);
    const phone=await browser.page(url+'/#'+pathSide,true,{width:320,height:568});
    phone.width=320;
    await phone.visible(side);
    await phone.fill(side,'这段是侧聊草稿');
    await open(phone,'approval');
    await shot(phone,'320-side-request');
    await phone.click(approval+' button:nth-child(2)');
    const sideAgent=codex.sessions.at(-1);
    await until(()=>received(sideAgent).length===1,'侧聊就地拒绝');
    assert.match(received(sideAgent)[0],/:deny$/);
    assert.equal(await val(phone,side),'这段是侧聊草稿');
    assert.equal(await phone.evaluate(()=>location.hash),'#'+pathSide);
    sideAgent.finishTurn();
    assert.deepEqual([primary,secondary,sideAgent].map(w=>received(w).length),[1,1,1]);
    const pending=await start('claude','hang');
    const work=claude.sessions.at(-1);
    const folder=join(root,'.git/refs/marina/checkpoints',pending.childThreadId);
    mkdirSync(folder,{recursive:true});
    const lock=join(folder,'1.lock');
    writeFileSync(lock,'test',{flag:'wx'});
    writeFileSync(join(root,'checkpoint.md'),'保存同一项任务的结果');
    work.report({type:'text.delta',text:'结束后仅保存现有内容'});
    work.finishTurn();
    const pathPending=href(threadId,'child',pending.childThreadId);
    await go(page,pathPending);
    const retry='[data-task-reader] [data-checkpoint-retry]:enabled';
    await page.visible(retry);
    await page.click(retry);
    await page.visible('[data-task-save-pending]');
    await page.visible('[data-task-reader] [data-save-error] summary');
    assert.equal(await page.evaluate(()=>document.querySelector('[data-save-error]').open), false);
    assert.equal(await page.evaluate(()=>document.querySelector('[data-child-switch]')?.selectedOptions[0]?.textContent.includes('待补存')), true);
    await page.click('[data-task-reader] [data-save-error] summary');
    await page.visible('[data-task-reader] [data-save-error] pre');
    await page.click('[data-task-reader] [data-save-error] summary');
    await shot(page,'1280-retry');
    unlinkSync(lock);
    await page.click(retry);
    await page.wait(()=>!document.querySelector('[data-task-save-pending]')&&document.querySelector('[data-task-result]')?.textContent.includes('仅保存'),'等待回填');
    assert.deepEqual(work.received,['write:hang']);
    assert.equal(await page.evaluate(()=>location.hash),'#'+pathPending);
    assert.equal(await val(page,form),note);
    const saved=(await admin.call('delegation.list',{threadId})).tasks.find(t=>t.taskId===pending.taskId);
    assert.equal(saved.state,'completed');
    assert.equal(saved.attempts.length,1);
    console.log(JSON.stringify({sameRequest:true,approval:1,answer:1,side:1,viewerWrites:0,checkpoint:true,attempts:1,mainDraft:true}));
  }catch(error){
    if(page&&values.screenshots)try{writeFileSync(join(values.screenshots,'failure.png'),await page.screenshot())}catch{}
    throw error;
  }finally{
    admin?.dispose();
    await browser.close();
    await app.close();
  }
});
