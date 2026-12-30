// 只对当前对话的实际消息作本地查找。录入超过一页的测试数据，驱动不能收到搜索词。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createApp } from '../../apps/server/src/app.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { createLiveTransport } from '../../apps/web/src/lib/live-transport.ts';
import { temporary } from '../../evals/perf/host.mjs';
import { chrome, until } from './chrome.mjs';

const {values} = parseArgs({options:{dist:{type:'string'},screenshots:{type:'string'}}});
if (values.screenshots) mkdirSync(values.screenshots,{recursive:true});
const input = '[data-message-find] input';
const compose = '.m-composer__textarea:enabled';
const capture = async (p, name) => {
  if (values.screenshots) writeFileSync(join(values.screenshots,name+'.png'), await p.screenshot());
};
const count = (p, text) => until(async () => p.evaluate(v =>
  document.querySelector('[data-message-count]')?.textContent === v, text),'匹配计数 '+text);
const setQuery = async (p, value) => {
  await p.evaluate(q => document.querySelector(q).select(),input);
  await p.fill(input,value);
};
const check = async (p, width, first, second) => {
  await p.visible(compose);
  await p.visible('.m-transcript__older');
  await p.visible('.m-transcript [data-work=plan]');
  await p.fill(compose,'/find check.run(1)');
  await p.click('[data-slash-command=find]');
  await p.visible(input);
  await count(p,'2 / 2');
  assert.equal(await p.evaluate(q => document.querySelector(q).value,compose),'');
  assert.equal(await p.evaluate(() => document.querySelectorAll('[data-message-hit]').length),1);
  assert.equal(await p.evaluate(() => [...CSS.highlights.get('ruddan-chat-hit')][0].toString()),'CHECK.run(1)');
  await p.press('Enter');
  await count(p,'1 / 2');
  await p.press('Enter',{shift:true});
  await count(p,'2 / 2');
  await p.click('[data-message-prev]');
  await count(p,'1 / 2');
  await p.click('[data-message-next]');
  await count(p,'2 / 2');
  await setQuery(p,'评估风险');
  await count(p,'1 / 1');
  assert.equal(await p.evaluate(() => [...CSS.highlights.get('ruddan-chat-hit')][0].toString()),'评估风险');
  await capture(p,width+'-find-plan');
  await setQuery(p,'无关私密内容');
  await count(p,'未找到');
  await setQuery(p,'最早的结论');
  await count(p,'未找到');
  await p.click('[data-message-older]');
  await count(p,'1 / 1');
  await p.wait(() => {
    const view=document.querySelector('.m-transcript').getBoundingClientRect();
    const hit=document.querySelector('[data-message-hit]')?.getBoundingClientRect();
    return hit && hit.top >= view.top - 1 && hit.bottom <= view.bottom + 1;
  },'对齐更早记录中的命中位置');
  assert.equal(await p.evaluate(()=>!!document.querySelector('[data-message-older]')),false);
  await capture(p,width+'-find-history');
  await p.press('Escape');
  await p.wait(()=>!document.querySelector('[data-message-find]') && !CSS.highlights.has('ruddan-chat-hit'),'关闭并清空查找');
  if (width === 560) {
    await p.click('[data-chat-find][aria-label="快找"]');
    await p.visible('.m-palette [role=combobox]');
    await p.press('Escape');
    await p.wait(()=>!document.querySelector('dialog[open]'),'退出快找');
  }
  await p.fill(compose,'/search');
  await p.click('[data-slash-command=search]');
  await p.visible('.m-palette [role=combobox]');
  await p.fill('.m-palette [role=combobox]','搜索正文');
  await p.click('[data-command="workspace:find"]');
  await p.visible(input);
  assert.equal(await p.evaluate(q=>document.querySelector(q).value,input),'');
  await p.click('[data-message-close]');
  await p.wait(()=>!document.querySelector('[data-message-find]'),'快找关闭');
  await p.fill(compose,'不会发送的草稿');
  await p.press('f',{control:true,shift:true});
  await p.visible(input);
  await setQuery(p,'check.run');
  await count(p,'2 / 2');
  assert.equal(await p.evaluate(q=>document.querySelector(q).value,compose),'不会发送的草稿');
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await p.evaluate(id=>{ location.hash='/threads/'+id; },second);
  await p.wait(()=>document.querySelector('.m-transcript')?.textContent.includes('无关私密内容'),'另一个同名对话');
  assert.equal(await p.evaluate(()=>!!document.querySelector('[data-message-find], [data-message-hit]') ||
    CSS.highlights.has('ruddan-chat-hit')),false);
  await p.evaluate(id=>{ location.hash='/threads/'+id; },first);
  await p.wait(()=>document.querySelector('.m-composer__textarea')?.value==='不会发送的草稿','原始输入仍在');
  await p.evaluate(q=>document.querySelector(q).select(),compose);
  await p.fill(compose,'');
  console.log(JSON.stringify({width,plan:true,earlier:true,hotkey:true,palette:true,private:true}));
};

await temporary(async dir=>{
  const driver = Object.assign(new FakeAdapter(),{id:'codex'});
  const app=createApp({dataDir:join(dir,'db'),staticDir:resolve(values.dist??'apps/web/dist'),
    knownBinaries:['codex'],idleReclaim:false,adapters:new Map([['codex',driver]])});
  const browser=chrome(dir);
  let admin, page;
  try {
    const {url}=await app.listen(0);
    admin=createLiveTransport({url:url.replace('http:','ws:')+'/rpc'});
    const newChat=async()=> (await admin.call('thread.create',{
      driverId:driver.id,cwd:dir,title:'同名对话',command:['codex'],mode:'supervised'
    })).thread.id;
    const a=await newChat(), b=await newChat();
    app.orchestrator.store.transaction(tx=>{
      const add=(id,payload)=>tx.appendEvent(id,payload,Date.now());
      const question=(id,text,workMode='chat')=>add(id,{type:'user.message',messageId:randomUUID(),followUp:'send',workMode,text});
      question(b,'无关私密内容');
      question(a,'最早的结论');
      for(let i=0;i<211;i++) question(a,'验证历史记录 '+i);
      question(a,'先运行 check.run(1)','plan');
      add(a,{type:'text.delta',plan:true,text:'请评估**风险**，再运行 `CHECK.run(1)`。'});
      add(a,{type:'turn.end',turnId:randomUUID(),plan:true,reason:'completed'});
    });
    const before=driver.sessions.flatMap(s=>s.received);
    for (const width of [1280,560,320]) {
      page=await browser.page(url+'/#/threads/'+a,width===320,{width,height:width===320?568:830});
      await check(page,width,a,b);
    }
    assert.deepEqual(driver.sessions.flatMap(s=>s.received),before);
  } catch(error) {
    if (page) {
      await capture(page,'error');
      console.error(await page.evaluate(()=>[document.querySelector('[data-message-count]')?.textContent,
        document.querySelector('[data-message-hit]')?.innerText,document.activeElement?.outerHTML?.slice(0,140)]));
    }
    throw error;
  } finally {admin?.dispose();await browser.close();await app.close();}
});
