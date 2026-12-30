// 由 chat-workspace.mjs 运行，复用同一个主对话、临时环境和浏览器。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { until } from './chrome.mjs';
import { form, val, go, select, choose, tool, findSetting } from './chat-workspace-helpers.mjs';

async function switchChildren(page, parent, thread, admin, snapshot) {
  const root = '[data-task-reader] ';
  const message = root + '[data-task-message]';
  const chooseChild = root + '[data-child-switch]';
  const panel = '[data-workspace-panel=tasks]';
  const first = '留给第一项';
  const second = '第二项自己的补充';
  const old = '主对话仍在这里';
  const {task:other} = await admin.call('delegation.create',{threadId:parent,driverId:'codex',title:'同名对话',
    prompt:'hang',commandId:randomUUID()});
  const peer = other.childThreadId;
  assert.ok(peer && peer!==thread);
  await page.visible(chooseChild);
  assert.equal(other.taskNumber,2);
  await page.wait(()=>document.querySelectorAll('[data-rail-child]').length>=2,'目录应包含新加的同名子任务');
  const tags = await page.evaluate(()=>({
    menu:[...document.querySelectorAll('[data-child-switch] option')].map(o=>o.innerText.trim().split(' · ')[0]),
    progress:[...document.querySelectorAll('[data-child-progress]')].map(el=>el.innerText.trim().split(' · ')[0]),
    rail:[...document.querySelectorAll('[data-rail-child]')].map(el=>el.innerText.trim()).sort(),
  }));
  assert.deepEqual(tags,{menu:['#1','#2'],progress:['子对话 #1','子对话 #2'],rail:['子对话 #1','子对话 #2']});
  const target = async (id, text) => {
    await page.visible(root+'[data-related-log="'+id+'"]');
    await page.visible(message);
    assert.equal(await val(page,chooseChild),id);
    assert.equal(await page.evaluate(()=>document.querySelector('[data-task-reader] .m-task-mail h4').innerText.split(' · ')[0]),
      '发给子对话 #' + (id === thread ? '1' : '2'));
    assert.equal(await val(page,message),text);
    assert.equal(await page.evaluate(()=>document.querySelectorAll('[data-related-log]').length),1);
    assert.equal(await val(page,form),old);
    assert.equal(await page.evaluate(()=>location.hash),'#/threads/'+parent+'?child='+id);
  };
  await page.fill(form, old);
  await target(thread,'');
  await page.fill(message, first);
  await choose(page,chooseChild,peer);
  await target(peer,'');
  await page.fill(message,second);
  await snapshot(page,'1280-peer-second');
  await page.back();
  await target(thread,first);
  await page.forward();
  await target(peer,second);
  await page.click(root+'[data-task-overview]');
  await page.visible('[data-task-focus]');
  await page.click('[data-task-focus]');
  await target(peer,second);
  const divider = panel+' [role=separator]';
  for (const key of ['Home','End']) {
    await page.evaluate(s=>document.querySelector(s).focus(),divider);
    await page.press(key);
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    const dims = await page.evaluate(panel=>{
      const dock=document.querySelector(panel);
      const box=dock.querySelector('.m-terminal-dock__body').getBoundingClientRect();
      const log=dock.querySelector('.m-related__scroll').getBoundingClientRect();
      const input=dock.querySelector('[data-task-message]').getBoundingClientRect();
      const action=dock.querySelector('[data-task-send]').getBoundingClientRect();
      return { width:box.width, messages:log.height, inputVisible:input.y>log.y && action.bottom<=box.bottom+1,
        noOverflow:dock.scrollWidth<=dock.clientWidth+1 };
    },panel);
    console.log(JSON.stringify({childReader:key,...dims}));
    await snapshot(page,'1280-peer-'+key);
    assert.ok(dims.messages>=155 && dims.inputVisible && dims.noOverflow,JSON.stringify(dims));
    await target(peer,second);
  }
  await page.click('[data-close-panel]');
  await page.wait(()=>!document.querySelector('[data-task-reader]'),'收起子对话');
  // 这个标识是子对话，不能被当成任意侧聊来读，更不能退回一条无关的旧侧聊。
  await go(page,'/threads/'+parent+'?side='+peer);
  await page.wait(()=>document.querySelector('[data-side-chat]')?.textContent.includes('已不可用'),'无关联的侧聊不展示内容');
  assert.equal(await page.evaluate(()=>!!document.querySelector('[data-related-log],[data-side-input]')),false);
  await page.click('[data-close-panel]');
  assert.equal(await val(page,form),old);
  assert.equal((await admin.call('delegation.list',{threadId:parent})).messages.length,0);
  console.log(JSON.stringify({twoChildren:true,sameTitle:true,stableTaskNumbers:true,separateDrafts:true,wrongSideRejected:true}));
}

export async function checkChatFamily(page, parent, admin, snapshot) {
  const {task} = await admin.call('delegation.create', {threadId: parent, driverId:'claude', title:'同名对话',
    prompt:'hang', commandId:randomUUID()});
  const thread = task.childThreadId;
  const left = 'a[href*="child=' + thread + '"]';
  const root = '[data-workspace-panel=tasks] ';
  const input = root + '[data-task-message]';
  const original = await val(page, form);
  await page.click(left + ' [data-rail-child]');
  await page.visible(root + '[data-related-log="' + thread + '"]');
  await page.visible(input);
  await page.fill(input, '只给右边补充的消息');
  await page.click(form);
  assert.equal(await val(page, form), original);
  await page.fill(form, '主对话仍可编辑');
  const pendingMain = await val(page,form);
  assert.equal(await val(page, input), '只给右边补充的消息');
  assert.ok(await page.evaluate(s => document.activeElement === document.querySelector(s), form));
  assert.equal(await page.evaluate(() => document.querySelector('[data-main-label]').innerText), '主对话');
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-child-progress]').length),1);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('.m-notice')].filter(el => el.innerText.startsWith('[Ruddan]')).length),0);
  await snapshot(page, '1280-parent-and-child');
  await page.click(root + '[data-related-find]');
  await page.fill(root + '[data-message-find] input','hang');
  await page.wait(()=>!!document.querySelector('[data-related-log] [data-message-hit]'),'在子对话找到任务');
  await page.click(form);
  await page.press('f',{control:true,shift:true});
  await page.visible('.m-transcript__wrap [data-message-find] input');
  assert.equal(await page.evaluate(()=>document.querySelectorAll('[data-message-find]').length),1);
  assert.equal(await val(page,'.m-transcript__wrap [data-message-find] input'),'');
  await page.fill('.m-transcript__wrap [data-message-find] input','查看项目');
  await page.wait(()=>!!document.querySelector('.m-transcript [data-message-hit]'),'在主对话命中');
  assert.equal(await val(page,input),'只给右边补充的消息');
  await page.press('Escape');
  await page.wait(()=>!document.querySelector('[data-message-find]'),'关闭查找时保留分栏');
  await page.click('[data-close-panel]');
  await page.wait(() => !document.querySelector('[data-workspace-panel=tasks]'), '收起子对话');
  assert.ok((await val(page, form)).includes('主对话仍可编辑'));
  await page.click(tool('tasks'));
  await page.visible(input);
  assert.equal(await val(page, input), '只给右边补充的消息');
  await page.click('[data-task-chat]');
  await page.visible('[data-chat-role=child]');
  await page.visible('[data-parent-chat]');
  await page.wait(() => document.querySelector('[data-workspace-tool=tasks]')?.ariaLabel === '所属任务','子对话从所属任务查看主对话');
  await page.click('.m-app__palette');
  await page.fill('.m-palette [role=combobox]','所属任务');
  await page.visible('[data-command="workspace:tasks"]');
  await select(page,'.m-palette [role=combobox]');
  await page.fill('.m-palette [role=combobox]','');
  await page.visible('[data-command="go:/threads"]');
  assert.equal(await page.evaluate(()=>!!document.querySelector('[data-command="workspace:race"], [data-command="workspace:side"]')),false);
  await page.click('[data-command="workspace:tasks"]');
  await page.visible(root + '[data-related-log="' + parent + '"]');
  await page.visible(root + '[data-parent=true] [data-task-message]');
  await page.wait(() => !!document.querySelector('[data-parent=true] [data-related-log] .m-related__mine'), '读取主对话的内容');
  assert.ok(await page.evaluate(()=>document.querySelector('[data-parent=true] [data-related-log]').innerText.includes('查看项目')));
  assert.equal(await val(page,input),'');
  await page.fill(input,'准备回报主对话');
  await snapshot(page, '1280-child-and-parent');
  await page.click('[data-chat-role=child]');
  await page.click('dialog[open] [data-role-choice=main]');
  await page.visible('[data-chat-role=main]');
  await page.visible(root + '[data-related-log="' + thread + '"]');
  assert.ok((await val(page, form)).includes('主对话仍可编辑'));
  await page.back();
  await page.visible('[data-chat-role=child]');
  await page.visible(root + '[data-parent=true] [data-task-message]');
  assert.equal(await val(page,input),'准备回报主对话');
  await page.click('[data-close-panel]');
  await page.wait(() => !document.querySelector('[data-workspace-panel=tasks]'), '回到单页子对话');
  const match = async () => {
    await page.click('.m-app__palette');
    await page.fill('.m-palette [role=combobox]', '同名对话');
    const entry = id => '[data-command="thread:' + id + '"]';
    await page.visible(entry(thread));
    await page.visible(entry(parent));
    assert.ok(await page.evaluate(s => document.querySelector(s)?.innerText.includes('主对话'), entry(parent)));
    assert.ok(await page.evaluate(s => document.querySelector(s)?.innerText.includes('子对话'), entry(thread)));
    return entry(thread);
  };
  const first = await match();
  await snapshot(page, '1280-find-family');
  await page.click(first);
  await page.visible(root + '[data-related-log="' + thread + '"]');
  assert.equal(await val(page, form),pendingMain);
  assert.equal(await val(page, input),'只给右边补充的消息');
  const preference = '[data-setting=childOpen] select';
  await go(page,'/settings?panel=chat');
  await page.visible('[data-find-settings]');
  await findSetting(page,'子对话打开方式','childOpen');
  await choose(page,preference,'page');
  const before = await page.evaluate(() => { location.reload(); return performance.timeOrigin; });
  await until(() => page.evaluate((previous,s) => performance.timeOrigin !== previous &&
    document.querySelector(s)?.value === 'page',before,preference),'刷新后仍为单独打开');
  assert.equal(await val(page,preference),'page');
  const standalone = '/threads/' + thread;
  await page.click(await match());
  await page.visible('[data-chat-role=child]');
  assert.equal(await page.evaluate(()=>location.hash),'#' + standalone);
  for (const [path,selector] of [['/threads/'+parent,'.m-rail a'],['/threads','a.m-threads__row']]) {
    await go(page,path);
    await page.click(selector + '[href="#' + standalone + '"]');
    await page.visible('[data-chat-role=child]');
    assert.equal(await page.evaluate(()=>location.hash),'#' + standalone);
  }
  await go(page,'/settings?panel=chat');
  await choose(page,preference,'split');
  await go(page,'/threads/'+parent+'?child='+thread);
  await page.visible('[data-task-reader] [data-task-message]');
  await switchChildren(page,parent,thread,admin,snapshot);
  console.log(JSON.stringify({familySearch:true,childOpen:['split','page'],sources:['palette','rail','list']}));
}
