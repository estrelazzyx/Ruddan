// 在两个本机页面完成首次配置，平台只使用临时回环，取得的配置一路核对到实际驱动调用。
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chrome, until } from '../../tests/e2e/chrome.mjs';
import { jobHost } from '../../apps/server/test/job-host.ts';

const form = '.m-profiles__editor';
const row = '.m-profiles__row';
const submit = '.m-bots__editor button[type="submit"]:enabled';
const edit = row+' .m-profiles__buttons button:nth-child(2)';
const save = form+' button[type=submit]';

async function choose(page,selector,value) {
  await until(()=>page.evaluate((s,v)=>[...document.querySelector(s)?.options??[]].some(o=>o.value===v),selector,value),
    '等候配置选项 '+selector);
  await page.evaluate((s,v)=>{
    const el=document.querySelector(s);
    el.value=v;
    el.dispatchEvent(new Event('change',{bubbles:true}));
  },selector,value);
}
async function replace(page,selector,value) {
  await page.visible(selector);
  await page.evaluate(s=>document.querySelector(s).select(),selector);
  await page.fill(selector,value);
}
async function capture(page,name) {
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  const dir=process.env.MARINA_JOURNEY_IMAGES;
  if (dir) {
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,name+'.png'),await page.screenshot());
  }
}

it('FR-ORG-08 · 从首次添加账号到机器人的实际审批和回执，旧设置页不能改写启用中的配置',async t=>{
  const deliveries=[];
  const token='8051000:'+randomUUID();
  const secret=randomUUID();
  const host=await jobHost(t,{staticDir:resolve('apps/web/dist'), imFetch:async(url,init)=>{
    assert.equal(String(url),'https://api.telegram.org/bot'+token+'/sendMessage');
    deliveries.push(JSON.parse(String(init.body)));
    return Response.json({ok:true});
  }},[],['claude']);
  const {url}=await host.app.listen(0);
  const dir=join(host.dir,'browser');
  mkdirSync(dir);
  const browser=chrome(dir);
  try {
    const desktop=await browser.page(url+'/#/settings?panel=instances');
    await desktop.click('.m-profiles__head button.m-btn--primary');
    await choose(desktop,form+' select','claude');
    await replace(desktop,form+' input[maxlength="72"]','发布专用账号');
    await replace(desktop,form+' input[maxlength="1024"]',process.execPath);
    await desktop.click(form+' details summary');
    const env=form+' details label:last-of-type textarea';
    await replace(desktop,env,'MARINA_GROUP=release');
    await desktop.click(save);
    await desktop.visible(row);
    const account=(await host.call('provider.instanceSettings',{})).instances[0];
    assert.equal(account.env.MARINA_GROUP,'release');
    await desktop.click(edit);
    await desktop.click(form+' details summary');
    await replace(desktop,env,'MARINA_GROUP=changed');

    const phone=await browser.page(url+'/#/settings?panel=bots',true,{width:320,height:640});
    await phone.click('[data-add-bot]');
    await choose(phone,'[data-bot-platform]','telegram');
    await phone.fill('[data-bot-name]','发布助手');
    for (const [key,val] of Object.entries({secret,botToken:token,botUsername:'Ruddan_demo_bot'})) {
      await phone.fill('[data-credential='+key+']',val);
    }
    await phone.click(submit);
    await choose(phone,'[data-bot-project]',host.repo);
    await phone.click('.m-bots [data-model-picker]');
    await phone.click('[data-model-tab=claude]');
    await choose(phone,'.m-picker__config',JSON.stringify(['claude',account.id]));
    await phone.click('[data-model-levels=claude-sonnet-5-6]');
    await phone.click('[data-effort=max]');
    await phone.visible('.m-bots [data-model-picker][data-instance="'+account.id+'"][data-current-effort=max]');
    await phone.fill('[data-bot-chat]','123');
    await phone.fill('[data-bot-senders]','17');
    await phone.click('[data-bot-private]');
    await phone.fill('[data-bot-approvers]','25');
    await capture(phone,'320-agent');
    await phone.click(submit);
    await phone.visible('[data-bot-url]');
    const bot=(await host.call('im.list',{})).bindings[0];
    assert.equal(bot.providerInstanceId,account.id);
    const showsAccount = async (page,label) => until(
      ()=>page.evaluate(name=>document.querySelector('[data-bot-account]')?.textContent===name,label),
      '机器人概览显示当前选定的个人账号');
    await showsAccount(phone,'发布专用账号');
    assert.equal(deliveries.length,0);
    await desktop.click(save);
    await desktop.wait(()=>!!document.querySelector('.m-profiles[aria-busy=false] :is([role=alert],.m-profiles__row)'),'账号编辑已返回');
    assert.equal((await host.call('provider.instanceSettings',{})).instances[0].env.MARINA_GROUP,'release');
    await desktop.visible('.m-profiles [role=alert]');
    await desktop.visible(save+':disabled');
    await capture(desktop,'1280-stale');

    const post=async body=>{
      const response=await fetch(url+bot.callbackPath,{method:'POST',headers:{
        'X-Telegram-Bot-Api-Secret-Token':secret,'Content-Type':'application/json'},body:JSON.stringify(body)});
      assert.ok(response.ok);
    };
    const task={update_id:1,message:{from:{id:17},chat:{id:123},text:'/ruddan run ask-permission'}};
    await post(task);
    await post(task);
    const card=()=>deliveries.find(d=>d.reply_markup);
    await until(()=>!!card(),'审批卡已发出');
    const session=host.claude.sessions[0];
    assert.equal(host.claude.sessions.length,1);
    assert.equal(session.input.env.HOME,account.dataDir);
    assert.equal(session.input.env.MARINA_GROUP,'release');
    assert.equal(session.input.mode,'supervised');
    assert.equal(session.input.cwd,host.repo);
    assert.equal(session.input.model,'claude-sonnet-5-6');
    const thread=host.app.orchestrator.getThread(session.input.threadId);
    assert.equal(thread.provider.instanceId,account.id);
    assert.equal(thread.effort,'max');
    const ref=card().text.match(/R-[0-9A-F]{10}/)?.[0];
    assert.ok(ref);
    const data=card().reply_markup.inline_keyboard[0][0].callback_data;
    const approval={update_id:2,callback_query:{id:'job',from:{id:25},data,message:{from:{id:8051000},chat:{id:123}}}};
    await post(approval);
    await post(approval);
    await until(()=>session.received.length===2,'审批仅生效一次');
    assert.deepEqual(session.received,['write:ask-permission','respond:req-1-1:allow']);
    session.finishTurn();
    await until(()=>deliveries.some(d=>d.text.includes(ref) && d.text.includes('执行已结束')),'对应任务的最终回执');
    await phone.visible('[data-bot-tasks] [data-bot-state=ready]');
    await capture(phone,'320-ready');
    const locked=await browser.page(url+'/#/settings?panel=instances',true,{width:375,height:812});
    await locked.visible(edit+':disabled');
    await locked.evaluate(s=>document.querySelector(s).scrollIntoView({block:'center'}),row);
    await capture(locked,'375-account-in-use');
    await locked.click(row+' a[href="#/settings?panel=bots"]');
    await locked.click('[data-bot-toggle]');
    await locked.visible('[data-bot-enabled=false]');
    await locked.back();
    await locked.visible(edit+':enabled');
    await locked.click(edit);
    await replace(locked,form+' input[maxlength="72"]','新账号名称');
    await locked.click(save);
    await locked.visible(row);
    const updated=(await host.call('provider.instanceSettings',{})).instances[0];
    assert.equal(updated.label,'新账号名称');
    assert.equal(updated.id,account.id);
    assert.equal(updated.dataDir,account.dataDir);
    await phone.click('[data-bot-reload]');
    await showsAccount(phone,'新账号名称');
    await phone.click('[data-bot-toggle]');
    await phone.visible('[data-bot-enabled=true]');
    await post(task); // 旧事件不会因暂停、改名、再启用而重新派活。
    await post(approval);
    assert.equal((await host.call('im.list',{})).tasks.length,1);
    assert.equal(host.claude.sessions.length,1);
  } finally {await browser.close();}
});
