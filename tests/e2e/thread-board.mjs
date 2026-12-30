// FR-ORG-01/04 · 同一台隔离主机，两端看板和一台配对只读设备。仅使用假驱动。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createApp } from '../../apps/server/src/app.ts';
import { makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { FakeAdapter, FAKE_CAPABILITIES } from '../../apps/server/test/fake-adapter.ts';
import { createLiveTransport } from '../../apps/web/src/lib/live-transport.ts';
import { temporary } from '../../evals/perf/host.mjs';
import { chrome, until } from './chrome.mjs';
import { pairDevice, verifyWidth } from './cross-environment-inbox.mjs';

const { values } = parseArgs({ options: { dist: { type: 'string' }, screenshots: { type: 'string' } } });
const card = id=>'[data-board-card="'+id+'"]';
const col = lane=>'[data-board-lane="'+lane+'"]';
const tab = lane=>'[data-board-tab="'+lane+'"]';
const moved = (page,id,lane) => until(()=>page.evaluate(s=>!!document.querySelector(s),col(lane)+' '+card(id)),lane);
const option = id=>'[data-move-card="'+id+'"]';
const agent = id => Object.assign(new FakeAdapter(), { id, capabilities: { ...FAKE_CAPABILITIES, supportsModelSelection:true } });
const snap = async (p,name)=>{
  await verifyWidth(p);
  const excess=await p.evaluate(()=>[...document.querySelectorAll('.m-threads,.m-board,.m-board__switch,[data-board-card],.m-board__body')]
    .filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+1).map(el=>[el.className,el.clientWidth,el.scrollWidth]));
  assert.deepEqual(excess,[]);
  if (values.screenshots) {
    mkdirSync(values.screenshots,{recursive:true});
    writeFileSync(join(values.screenshots,'board-'+p.width+'-'+name+'.png'),await p.screenshot());
  }
  console.log(JSON.stringify({name,width:p.width}));
};

await temporary(async directory=>{
  const app=createApp({dataDir:join(directory,'db'),staticDir:resolve(values.dist??'apps/web/dist'),knownBinaries:[],
    idleReclaim:false,remoteBind:'127.0.0.1',remotePort:0,adapters:new Map([['claude',agent('claude')],['codex',agent('codex')]])});
  let browser,admin,current;
  try {
    const {url}=await app.listen(0);
    const {port}=await app.remote.listen();
    admin=createLiveTransport({url:url.replace('http:','ws:')+'/rpc'});
    const projectRoot=realpathSync(makeRepo(directory,'项目控制台'));
    const make=async (title,driverId='claude')=>(await admin.call('thread.create',{
      title,driverId,mode:'supervised',command:[driverId],projectRoot})).thread.id;
    const early=await make('整理移动端导航');
    const later=await make('梳理权限与设备配对','codex');
    const passed=await make('检查新建对话的表单交互','codex');
    const merged=await make('合并搜索与筛选入口');
    const root=await make('复核分支差异');
    const store=app.orchestrator.store;
    // 构造静态的已验证与已合并记录，不对真实仓库或服务执行合并。
    store.transaction(tx=>tx.updateThreadState(passed,'ready','verify:passed',Date.now()));
    store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(merged,JSON.stringify({state:'merged'}));
    browser=chrome(directory);
    const open=async (href,width,height,mobile=width<640)=>({...await browser.page(href,mobile,{width,height}),width});
    const desk=current=await open(url+'/#/threads',1440,880);
    await desk.visible('.m-threads__row');
    await desk.click('[data-board-switch]');
    await desk.visible(col('ready')+' '+card(passed));
    await desk.visible(col('merged')+' '+card(merged));
    const {task}=await admin.call('delegation.create',{threadId:root,driverId:'codex',worktree:'new',
      title:'检查快捷键冲突',prompt:'检查快捷键是否有重复',commandId:randomUUID()});
    let child;
    await until(async()=>{
      const item=(await admin.call('delegation.list',{threadId:root})).tasks.find(t=>t.taskId===task.taskId);
      child=item?.state==='completed' && item.childThreadId;
      return child;
    },'子任务完成');
    await desk.visible(col('review')+' '+card(child)+' [data-parent="'+root+'"]');
    const {task:running}=await admin.call('delegation.create',{threadId:root,driverId:'codex',title:'检查窄屏布局',prompt:'hang',commandId:randomUUID()});
    await desk.visible(col('doing')+' '+card(root));
    await desk.wait(()=>document.querySelectorAll('[data-board-card]').length===7,'动态增加两张子任务卡');
    await snap(desk,'active');
    const index=await admin.call('thread.board',{});
    assert.ok(index.cards.some(c=>c.delegation?.taskId===running.taskId));
    const phone=current=await open(url+'/#/threads?view=board',320,568);
    await phone.visible(tab('review'));
    await phone.click(tab('todo'));
    await phone.visible(card(early));
    await snap(phone,'todo');
    current=desk;
    await desk.drag(card(early)+' .m-board__body',col('review'),0.75);
    await moved(desk,early,'review');
    await moved(phone,early,'review');
    assert.equal((await admin.call('thread.get',{threadId:early})).thread.status,'idle');
    await desk.drag(card(early),card(child),0.1);
    await desk.wait(()=>document.querySelector('[data-board-lane=review] [data-board-card]')?.textContent.includes('整理移动端导航'),'真实拖放列内重排');
    await snap(desk,'arranged');
    current=phone;
    // 选中的列没有搜索结果时，切到匹配项所在列。
    await phone.click(tab('doing'));
    await phone.fill('.m-threads__search input','快捷键');
    await phone.visible(card(child)+' .m-board__parent');
    await phone.click(card(child)+' .m-board__parent');
    await phone.visible('.m-thread__title[title="复核分支差异"]');
    await phone.click('.m-thread__mobile-back a[href="#/threads?view=board"]');
    await phone.visible(card(child));
    assert.equal(await phone.evaluate(()=>document.querySelector('.m-threads__search input').value),'快捷键');
    assert.equal(await phone.evaluate(()=>document.querySelectorAll('[data-board-card]').length),1);
    await snap(phone,'returned');
    await phone.click(option(child));
    await phone.visible('[data-board-move=todo]');
    await snap(phone,'menu');
    await phone.back();
    await phone.wait(()=>!document.querySelector('.m-card-menu[open]'),'后退只收起移动菜单');
    await phone.click(option(child));
    await phone.click('[data-board-move=todo]');
    await phone.visible(col('todo')+' '+card(child));
    await moved(desk,child,'todo');
    await phone.click(option(child));
    await phone.click('[data-board-move=auto]');
    await phone.visible(col('review')+' '+card(child));
    await moved(desk,child,'review');
    await phone.click('[data-board-switch]');
    await phone.wait(()=>document.querySelectorAll('.m-threads__row').length===1,'返回列表仍保持筛选');
    await phone.click('[data-board-switch]');
    await phone.visible(card(child));
    current=desk;
    await desk.activate();
    await desk.evaluate(s=>document.querySelector(s).focus(),option(later));
    await desk.press('Enter');
    await desk.visible('[data-board-move=doing]');
    assert.equal(await desk.evaluate(()=>!!document.querySelector('[data-board-move=merged]')),false);
    await desk.press('Tab');
    assert.equal(await desk.evaluate(()=>document.activeElement?.dataset.boardMove),'doing');
    await desk.press('Enter');
    await moved(desk,later,'doing');
    await desk.click(option(later));
    await desk.click('[data-board-move=auto]');
    await moved(desk,later,'todo');
    await snap(desk,'keyboard');
    // 移动窗口打开后发生跨设备变动，旧位置不能再写入。
    await desk.click(option(later));
    await desk.visible('[data-board-move=doing]');
    const previous=await admin.call('thread.board',{});
    await admin.call('thread.moveCard',{expectedVersion:previous.version,threadId:later,lane:'review',commandId:randomUUID()});
    await desk.wait(()=>document.querySelector('.m-card-menu[open] [role=status]') &&
      !document.querySelector('[data-board-move]'),'卡片已移动，旧菜单不可提交');
    await desk.press('Escape');
    await desk.wait(()=>!document.querySelector('.m-card-menu[open]'),'关掉过期菜单');
    await desk.click(card(later)+' .m-board__body');
    const edit='.m-composer__textarea:enabled';
    await desk.fill(edit,'/board 保留未发送的工作说明');
    await desk.visible('[data-slash-command=board]');
    await desk.press('Enter');
    await desk.visible(card(later));
    await desk.back();
    await desk.visible(edit);
    assert.equal(await desk.evaluate(s=>document.querySelector(s).value,edit),'保留未发送的工作说明');
    await desk.click('.m-thread__project');
    await desk.visible(card(later));
    await desk.click('.m-app__new');
    const draft='dialog[open] .m-create__body textarea';
    await desk.fill(draft,'/看板');
    await desk.visible('[data-slash-command=board]');
    await desk.press('Enter');
    await desk.wait(()=>!document.querySelector('dialog[open]') && !!document.querySelector('[data-board]'),'从看板上新建的弹窗直接回到看板');
    assert.equal((await admin.call('thread.list',{})).threads.length,7);
    assert.equal((await admin.call('thread.get',{threadId:later})).thread.status,'idle');
    await snap(desk,'slash');
    const viewer=current=await open('http://127.0.0.1:'+port+'/#/threads?view=board',375,812);
    await pairDevice(viewer,{admin},'.m-join','viewer');
    await viewer.evaluate(()=>{location.hash='/threads?view=board';});
    await viewer.visible(tab('review'));
    await viewer.click(tab('review'));
    await viewer.visible(card(child));
    assert.equal(await viewer.evaluate(()=>document.querySelectorAll('[data-move-card],article[draggable=true]').length),0);
    await snap(viewer,'viewer');
    await viewer.click(card(child)+' .m-board__body');
    await viewer.visible('.m-thread h1[title]');
    await viewer.back();
    await viewer.visible(card(child));
  } catch(error) {
    if (current) {
      const diagnostic=await current.evaluate(()=>({route:location.hash.split('?')[0],
        alerts:Array.from(document.querySelectorAll('[role=alert]'),e=>e.innerText),
        cards:Array.from(document.querySelectorAll('[data-board-card]'),e=>[e.closest('section')?.dataset.boardLane,e.innerText.slice(0,60)])}));
      console.error(diagnostic);
      if(values.screenshots) writeFileSync(join(values.screenshots,'board-failure.png'),await current.screenshot());
    }
    throw error;
  } finally {admin?.dispose(); await Promise.all([browser?.close(),app.close()]);}
});
