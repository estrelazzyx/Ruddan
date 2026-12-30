// 通过真实的目录、输入框、侧栏和返回键验证。只连接临时回环服务和脚本化驱动。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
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
import { form, val, go, select, choose, tool, findSetting } from './chat-workspace-helpers.mjs';
import { checkChatFamily } from './chat-family.mjs';

const { values } = parseArgs({ options: { dist: { type: 'string' }, screenshots: { type: 'string' } } });
if (values.screenshots) mkdirSync(values.screenshots, { recursive: true });
const snapshot = async (page, name) => {
  if (values.screenshots) writeFileSync(join(values.screenshots, name + '.png'), await page.screenshot());
  const fields = 'html,.m-provider-default,.m-agent-list__program,.m-agent-options,.m-side-chat,.m-webpane,.m-side-diff,.m-tasks,.m-thread__space,.m-settings__group,.m-race-box,.m-race-option,.m-race-diff,.m-reply-selection,.m-role-dialog,.m-role-dialog .m-dialog__body,[data-role-choice]';
  const wide = await page.evaluate(query => [...document.querySelectorAll(query)].filter(el =>
    el.getClientRects().length && el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.scrollWidth, el.clientWidth]), fields);
  assert.deepEqual(wide, [], name);
  console.log(JSON.stringify({ name, overflow: false }));
};
const agent = id => Object.assign(new FakeAdapter(), {id, capabilities: {
  ...FAKE_CAPABILITIES, permissionModes: id === 'claude' ? ['supervised','autoAcceptEdits','fullAccess'] : ['supervised','auto','fullAccess'],
  supportsModelSelection: true, supportsTurnModel: true, supportsTurnEffort: true,
}});
const btn = '[data-model-picker][data-model="claude-opus-5-5"][data-current-effort=max]';
const settings = '[data-agent-options=claude] ';
async function providers(page, width, parent) {
  await findSetting(page,'聚焦输入框快捷键','key-compose');
  assert.equal(await page.evaluate(() => document.querySelectorAll('.m-key-bind').length),11);
  await findSetting(page,'浏览器预览尺寸','browserSize');
  await findSetting(page,'终端光标形状','terminalCursor');
  await findSetting(page,'消息字号','chatFontSize');
  await findSetting(page,'Claude程序路径','agent-claude');
  await page.visible(settings + '[data-model-picker]');
  await page.click('[data-program=claude]');
  await page.wait(()=>!document.querySelector('[data-agent-options=claude]'),'收起 Claude');
  await findSetting(page,'Claude','agent-claude');
  await page.visible(settings + '[data-model-picker]');
  const programPath = '.m-agent-list__edit input';
  await page.fill(programPath,'/draft/unconfirmed/claude');
  await page.fill('[data-find-settings]','Codex 强度');
  await page.click('[data-go-setting$="setting=model-codex"]');
  await page.visible('.m-provider-path .m-form__warning[role=status]');
  assert.equal(await val(page,programPath),'/draft/unconfirmed/claude');
  await page.click('.m-agent-list__edit .m-set-inline button:first-child:enabled');
  await page.visible('[data-agent-options=codex]');
  await findSetting(page,'Claude强度','model-claude');
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-model-picker')), true);
  await page.click('[data-program=claude]');
  await findSetting(page,'opus5.5','model-claude');
  await page.visible(settings + '[data-model-picker]');
  await page.click(settings + '[data-model-picker]');
  await page.click('[data-model-menu][open] [data-model-levels=claude-opus-5-5]');
  await page.click('[data-model-menu][open] [data-effort=max]');
  await page.visible(settings + btn);
  assert.equal(await page.evaluate(s => !!document.querySelector('[data-default-agent] ' + s), btn), false);
  await page.click('[data-provider-make-default=claude]:enabled');
  await page.visible('[data-default-agent] ' + btn);
  await snapshot(page, width + '-provider');
  await page.click('[data-agent-accounts=claude]');
  await page.visible('[data-filter-accounts=claude]');
  await page.click('.m-profiles__head button.m-btn--primary');
  assert.equal(await val(page, '.m-profiles__editor select'), 'claude');
  await page.click('.m-profiles__editor button[type=button]');
  await page.click('[data-filter-accounts] a[href*="providers"]');
  await page.visible(settings + btn);
  await page.click('[data-default-agent] a[href*="panel=chat"]');
  await page.visible('[data-setting=defaultModel] ' + btn);
  await go(page, '/threads?new=1');
  await page.visible('dialog[open] ' + btn);
  await snapshot(page, width + '-default-applied');
  await page.press('Escape');
  await page.wait(() => !document.querySelector('dialog[open]'), '新建关闭');
  await go(page, '/threads/' + parent);
  await page.visible(form);
  await page.visible('.m-composer [data-model-picker]');
  assert.equal(await page.evaluate(s => !!document.querySelector('.m-composer ' + s), btn), false);
}

async function raceDraft(page,width,admin,threadId) {
  const prompt = '修复登录并补回归 ' + width;
  await page.fill(form, '/race ' + prompt);
  await page.click('[data-slash-command=race]');
  await page.visible('[data-race-prompt]');
  await page.wait(()=>document.querySelector('[data-race-prompt]')?.value?.includes('登录'), '竞速接到任务');
  assert.equal(await val(page,'[data-race-prompt]'),prompt);
  assert.equal(await val(page,form),'','命令参数转入竞速草稿，避免重复发到主对话');
  const row = '[data-race-candidate="1"] [data-model-picker]';
  await page.visible(row + '[data-driver=claude]');
  await page.click(row);
  await page.click('[data-model-menu][open] [data-model-levels=claude-opus-5-5]');
  await page.click('[data-model-menu][open] [data-effort=max]');
  await page.visible(row+'[data-model="claude-opus-5-5"][data-current-effort=max]');
  await page.click('[data-race-add]');
  await page.click('[data-race-candidate="2"] [data-model-picker]');
  await page.click('[data-model-menu][open] [data-model-levels=claude-opus-5-5]');
  await page.click('[data-model-menu][open] [data-effort=low]');
  await page.visible('[data-race-candidate="2"] [role=alert]');
  await page.visible('[data-race-start]:disabled');
  await page.click('[data-race-candidate="2"] [data-race-remove]');
  await page.click('[data-race-start]:enabled');
  await page.visible('[data-race-confirm-start]');
  assert.match(await page.evaluate(()=>document.querySelector('[data-race-review]').innerText),/最高/);
  await snapshot(page,width+'-race-confirm');
  await page.click('[data-race-tasks]');
  await page.visible('[data-task-prompt]');
  assert.equal(await val(page,'[data-task-prompt]'),'');
  await page.fill('[data-task-prompt]','另一个协作任务');
  await page.click('[data-race-open]');
  await page.visible('[data-race-prompt]');
  assert.equal(await val(page,'[data-race-prompt]'),prompt);
  await page.visible(row+'[data-current-effort=max]');
  await page.back();
  await page.wait(()=>!document.querySelector('[data-race-prompt]'),'退出竞速');
  assert.equal(await val(page,form),'');
  await page.fill(form, '/竞速 另一个任务');
  await page.click('[data-slash-command=race]');
  await page.visible('[data-race-prompt]');
  assert.equal(await val(page,'[data-race-prompt]'),prompt);
  await page.visible('[data-race-keep]');
  await page.click('[data-race-keep]');
  await snapshot(page,width+'-race-draft');
  await page.click('[data-race-tasks]');
  await page.visible('[data-task-prompt]');
  assert.equal(await val(page,'[data-task-prompt]'),'另一个协作任务');
  await select(page,'[data-task-prompt]');
  await page.fill('[data-task-prompt]','');
  assert.equal(await val(page,'[data-task-prompt]'),'');
  await page.back();
  await page.wait(()=>!document.querySelector('[data-task-prompt]'),'退出委派');
  assert.equal(await val(page,form),'另一个任务');
  if (width < 900) {
    await page.click('[data-workspace-menu]');
    await page.visible('[data-chat-find]');
    assert.equal(await page.evaluate(() => document.querySelectorAll('[data-workspace-tool=terminal]').length), 1);
    assert.equal(await page.evaluate(() => document.querySelector('[data-workspace-menu]')?.innerText.trim()), '工具');
    await snapshot(page,width+'-tools-search');
    await page.click('[data-chat-find]');
  } else {
    await page.click('.m-app__palette');
  }
  await page.visible('.m-palette [role=combobox]');
  for (const [term,key] of [['侧聊','side'],['子对话','tasks'],['竞速','race']]) {
    await select(page,'.m-palette [role=combobox]');
    await page.fill('.m-palette [role=combobox]',term);
    await page.visible('[data-command="workspace:'+key+'"]');
  }
  await snapshot(page,width+'-race-find');
  await page.click('[data-command="workspace:race"]');
  await page.visible('[data-race-prompt]');
  assert.equal(await val(page,'[data-race-prompt]'),prompt);
  assert.equal(await page.evaluate(()=>!!document.querySelector('[data-race-keep]')),false);
  await page.back();
  await page.wait(()=>!document.querySelector('[data-race-prompt]'),'快找退出竞速');
  assert.equal(await val(page,form),'另一个任务');
  assert.equal((await admin.call('race.list',{threadId})).races.length,0);
  assert.equal((await admin.call('delegation.list',{threadId})).tasks.length,0);
  assert.equal((await admin.call('thread.get',{threadId})).thread.status, 'idle');
  await select(page,form);
  await page.fill(form,'');
  assert.equal(await val(page,form),'');
}

async function checkRoles(page, name, english = false) {
  await page.click('[data-chat-role="main"]');
  await page.visible('dialog[open] [data-role-choice=child]');
  const items = await page.evaluate(async () => {
    await document.fonts.ready;
    const dialog = document.querySelector('dialog[open].m-role-dialog');
    const area = dialog.querySelector('.m-dialog__body').getBoundingClientRect();
    return [...dialog.querySelectorAll('[data-role-choice]')].map(item => {
      const r = item.getBoundingClientRect();
      return {
        role: item.dataset.roleChoice,
        visible: r.height >= 44 && r.top >= Math.max(area.top, 0)-1 &&
          r.bottom <= Math.min(area.bottom, innerHeight)+1 && r.left >= 0 && r.right <= innerWidth &&
          item.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
        label: item.querySelector('strong').textContent,
        text: item.querySelector('small').textContent,
      };
    });
  });
  await snapshot(page,name);
  assert.deepEqual(items.map(x=>x.role), ['main','child','side']);
  assert.deepEqual(items.map(x=>x.label), english ? ['Main chat','Child chat','Side chat'] : ['主对话','子对话','侧边聊天']);
  assert.deepEqual(items.map(x=>x.visible), [true,true,true], name);
  assert.match(items[1].text, english ? /main chat/i : /回到主对话/);
  assert.match(items[2].text, english ? /quote/i : /主动引用/);
}

async function quoteReply(page, width, parent, admin, driver) {
  const main = '还没发出去的主对话草稿';
  const waiting='[data-task-prompt]';
  const before=driver.sessions.length;
  const excerpt='> 主对话 · 智能体\n> 查看项目\n\n';
  const hide=width>900?'[data-close-panel]':'[data-hide-tool]';
  const selectReply=async (cross=false) => {
    await page.visible('.m-transcript .m-msg--agent p');
    await page.evaluate(async cross => {
      const body=document.querySelector('.m-transcript');
      const p=body.querySelector('.m-msg--agent p');
      const range=document.createRange();
      if (cross) range.setStart(body.querySelector('.m-msg--user'),0);
      else range.setStart(p.firstChild,0);
      range.setEnd(p.firstChild,'查看项目'.length);
      const selection=getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    },cross);
    if(!cross) await page.visible('[data-selection-side]');
  };
  await page.fill(form,main);
  await selectReply(true);
  assert.equal(await page.evaluate(()=>!!document.querySelector('[data-reply-selection]')),false);
  await selectReply();
  await snapshot(page,width+'-quote-options');
  await page.press('Escape');
  await page.wait(()=>!document.querySelector('[data-reply-selection]'),'取消摘录');
  await selectReply();
  await page.click('[data-selection-side]');
  await page.visible('[data-side-input]');
  assert.equal(await val(page,'[data-side-input]'),excerpt);
  await page.wait(() => {
    const el = document.querySelector('[data-side-input]');
    return el && el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
  }, '光标在选段之后');
  await snapshot(page,width+'-quote-side');
  await page.click(hide);
  await selectReply();
  await page.click('[data-selection-task]');
  await page.visible(waiting);
  assert.equal(await val(page,waiting),excerpt);
  await snapshot(page,width+'-quote-task');
  await select(page,waiting);
  await page.fill(waiting,'');
  await page.click(width>900?'[data-close-panel]':'[data-tasks-close]');
  await page.wait(()=>!document.querySelector('[data-child-panel], dialog[open].m-task-sheet'),'关闭未提交任务');
  assert.equal(await val(page,form),main);
  // 同一摘录再选一次，不重复带入；两份接收草稿各自独立。
  await selectReply();
  await page.click('[data-selection-side]');
  await page.visible('[data-side-input]');
  assert.equal(await val(page,'[data-side-input]'),excerpt);
  await select(page,'[data-side-input]');
  await page.fill('[data-side-input]','');
  await page.click(hide);
  assert.equal(await val(page,form),main);
  await select(page,form);
  await page.fill(form,'');
  assert.equal(driver.sessions.length,before);
  assert.equal((await admin.call('thread.sideChats',{threadId:parent})).threads.length,0);
  assert.equal((await admin.call('delegation.list',{threadId:parent})).tasks.length,0);
  console.log(JSON.stringify({width,quote:true,onlySelection:true,keptMain:true,started:0}));
}

async function side(page, width, parent, admin, driver) {
  const question = '解释这里的边界 ' + width;
  const before = driver.sessions.length;
  await checkRoles(page, width + '-roles');
  await page.click('dialog[open] [data-role-choice=side]');
  await page.visible('[data-side-input]');
  await page.click(width > 900 ? '[data-close-panel]' : '[data-hide-tool]');
  await page.wait(() => !document.querySelector('[data-side-input]'), '收起侧聊');
  await page.fill(form, '/btw ' + question);
  await page.click('[data-slash-command=side]');
  await page.visible('[data-side-input]');
  assert.equal(await val(page, '[data-side-input]'), question);
  assert.equal(await val(page, form), '');
  assert.equal(driver.sessions.length, before);
  const access = '[data-side-mode]';
  await page.visible(access);
  assert.equal(await val(page,access),'supervised');
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[data-side-mode] option')].map(o => o.value)),
    ['supervised','auto','fullAccess']);
  await choose(page,access,'fullAccess');
  await page.visible('[data-side-confirm]');
  assert.equal(await val(page,access),'supervised');
  assert.equal(await page.evaluate(() => document.querySelector('[data-side-submit]').disabled),true);
  await page.click('[data-side-confirm] button');
  assert.equal(await val(page,access),'supervised');
  await choose(page,access,'fullAccess');
  await page.click('[data-confirm-side-mode]');
  assert.equal(await val(page,access),'fullAccess');
  await choose(page,access, width === 1280 ? 'auto' : 'supervised');
  assert.equal(driver.sessions.length,before);
  await snapshot(page, width + '-new-side');
  if (width > 900) await page.fill(form, '这是主对话草稿');
  await page.click('[data-side-submit]:enabled');
  await page.visible('[data-side-chat] [data-quote-reply]:enabled');
  assert.equal(driver.sessions.length, before + 1);
  assert.deepEqual(driver.sessions.at(-1).received, ['write:' + question]);
  const { threads } = await admin.call('thread.sideChats', { threadId: parent });
  assert.equal(threads.length, 1);
  assert.equal(threads[0].sideOf, parent);
  assert.equal(threads[0].mode, width === 1280 ? 'auto' : 'supervised');
  assert.equal(driver.sessions.at(-1).input.mode,threads[0].mode);
  const later = '只留在侧边的另一个问题';
  await page.fill('[data-side-input]',later);
  await page.click('[data-side-submit]:enabled');
  await page.visible('[data-side-chat] [data-quote-source]');
  await choose(page,access,width === 1280 ? 'supervised' : 'auto');
  await until(async () => (await val(page,access)) === (width === 1280 ? 'supervised' : 'auto'),'修改已有侧聊的权限');
  assert.equal((await admin.call('thread.get',{threadId:parent})).thread.mode,'supervised');
  assert.equal((await admin.call('thread.get',{threadId:threads[0].id})).thread.mode,width === 1280 ? 'supervised' : 'auto');
  await page.click('[data-side-new]:enabled');
  await page.wait(() => document.querySelector('[data-side-mode]')?.value === 'supervised', '新侧聊回到监督');
  await choose(page,'[data-side-select]',threads[0].id);
  await page.visible('[data-side-full]');
  await page.fill('[data-side-input]', '保留侧边的草稿');
  await page.visible('[data-quote-source]');
  const earlier = await page.evaluate(() => document.querySelector('[data-quote-source] option:last-child').value);
  await choose(page, '[data-quote-source]', earlier);
  await page.visible('[data-related-log] [data-reply-seq][data-selected]');
  await page.click('[data-related-find]');
  await page.fill('[data-message-find] input','查看项目');
  await page.wait(()=>document.querySelector('[data-message-count]')?.textContent==='未找到','侧聊不能查到主对话');
  await select(page,'[data-message-find] input');
  await page.fill('[data-message-find] input',later);
  await page.wait(()=>document.querySelector('[data-message-count]')?.textContent==='2 / 2','仅查侧聊问答');
  await snapshot(page, width + '-side-find');
  await page.click('[data-message-close]');
  assert.equal(await val(page,'[data-side-input]'),'保留侧边的草稿');
  await snapshot(page, width + '-side');
  await page.click('[data-quote-reply]');
  await page.visible('[data-quote-reply]:disabled');
  await page.click(width > 900 ? '[data-close-panel]' : '[data-hide-tool]');
  const quoted = await val(page, form);
  assert.ok(quoted.includes('> 侧边聊天回复') && !quoted.includes(later));
  assert.ok(quoted.includes(question) && (width < 900 || quoted.startsWith('这是主对话草稿')));
  assert.equal(driver.sessions.length, before + 1);
  if (width < 900) await page.click('[data-workspace-menu]');
  await page.click(tool('side'));
  await page.visible('[data-side-full]');
  assert.equal(await val(page, '[data-side-input]'), '保留侧边的草稿');
  await page.click('[data-side-full]');
  await page.visible('[data-parent-chat]');
  if (width === 1280) {
    await page.click('[data-parent-split]');
    await page.visible('[data-side-chat] [data-related-log="'+threads[0].id+'"]');
    assert.equal(await val(page,'[data-side-input]'),'保留侧边的草稿');
    assert.equal(await val(page,form),quoted);
    await page.back();
    await page.visible('[data-parent-chat]');
  }
  assert.equal(await val(page, form), '保留侧边的草稿');
  await page.back();
  await page.visible('[data-side-full]');
  assert.equal(await val(page, '[data-side-input]'), '保留侧边的草稿');
  await page.visible('[data-message-for="' + parent + '"]');
  const sessions = driver.sessions.length;
  const taskDraft = '[data-task-prompt]';
  await page.click('[data-side-to-task]');
  await page.visible(taskDraft);
  assert.equal(await val(page,taskDraft),'保留侧边的草稿');
  await select(page,taskDraft);
  await page.fill(taskDraft,'先检查失败的用例');
  assert.equal(await val(page,taskDraft),'先检查失败的用例');
  await snapshot(page,width + '-delegate-draft');
  await page.back();
  await page.visible('[data-side-input]');
  assert.equal(await val(page, '[data-side-input]'), '保留侧边的草稿');
  await page.click('[data-side-to-task]');
  await page.visible(taskDraft);
  const draftBefore = '先检查失败的用例\n\n保留侧边的草稿';
  assert.equal(await val(page,taskDraft),draftBefore);
  await page.click('[data-task-quote]');
  await page.visible('[data-task-source]');
  assert.ok((await val(page,'[data-task-excerpt]')).includes('查看项目'));
  assert.equal(await page.evaluate(()=>document.querySelector('[data-task-submit]').disabled),true);
  await page.click('[data-task-context-cancel]');
  assert.equal(await val(page,taskDraft),draftBefore);
  await page.click('[data-task-quote]');
  const user = await page.evaluate(()=>[...document.querySelectorAll('[data-task-source] option')].find(el=>el.text.startsWith('你'))?.value);
  assert.ok(user);
  await choose(page,'[data-task-source]',user);
  await select(page,'[data-task-excerpt]');
  await page.fill('[data-task-excerpt]','只转交这行背景');
  await snapshot(page,width + '-task-context');
  await page.click('[data-task-add-context]');
  const revised = await val(page,taskDraft);
  assert.equal(revised,draftBefore + '\n\n> 主对话 · 你\n> 只转交这行背景\n\n');
  assert.ok(!revised.includes('127.0.0.1') && !revised.includes(later));
  assert.equal(driver.sessions.length,sessions);
  assert.equal((await admin.call('delegation.list',{threadId:parent})).tasks.length,0);
  await page.back();
  await page.visible('[data-side-input]');
  assert.equal(await val(page,form),quoted);
  await page.click(width > 900 ? '[data-close-panel]' : '[data-hide-tool]');
  assert.equal(await val(page, form), quoted);
}

async function selectSideModel(page,agent,model,effort) {
  const button = '[data-side-model] [data-model-picker]';
  await page.click(button+':enabled');
  await page.click('[data-model-menu][open] [data-model-tab="'+agent+'"]');
  await page.click('[data-model-menu][open] [data-model-levels="'+model+'"]');
  await page.click('[data-model-menu][open] [data-effort='+effort+']');
  await page.visible(button+'[data-model="'+model+'"][data-current-effort='+effort+']');
}
async function sideModels(page, width, parent, admin, claude, codex) {
  const access = '[data-side-mode]';
  const button = '[data-side-model] [data-model-picker]';
  const initial = (await admin.call('thread.get',{threadId:parent})).thread;
  const messages = () => [claude,codex].map(agent => agent.sessions.reduce((n,s)=>n+s.received.length,0));
  const counts = messages();
  const main = await val(page,form);
  if (width < 900) await page.click('[data-workspace-menu]');
  await page.click(tool('side'));
  await page.click('[data-side-new]:enabled');
  await page.visible(button+'[data-driver=codex]');
  await choose(page,access,'fullAccess');
  await page.click('[data-confirm-side-mode]');
  await selectSideModel(page,'claude','claude-opus-5-5','max');
  assert.equal(await val(page,access),'supervised');
  assert.deepEqual(await page.evaluate(()=>[...document.querySelector('[data-side-mode]').options].map(o=>o.value)),['supervised','autoAcceptEdits','fullAccess']);
  await page.click('[data-side-reset-model]');
  await page.visible(button+'[data-driver=codex]');
  const query = '只在这个新侧聊里解释';
  await page.fill('[data-side-input]',query);
  await selectSideModel(page,'claude','claude-opus-5-5','max');
  assert.deepEqual(messages(),counts);
  assert.equal((await admin.call('thread.sideChats',{threadId:parent})).threads.length,1);
  await snapshot(page,width+'-side-model');
  await page.click('[data-side-submit]:enabled');
  await page.visible('[data-side-chat] [data-quote-reply]:enabled');
  const {threads} = await admin.call('thread.sideChats',{threadId:parent});
  const s = threads.find(t => t.driverId==='claude');
  assert.equal(threads.length,2);
  assert.deepEqual([s?.model,s?.effort,s?.mode],['claude-opus-5-5','max','supervised']);
  assert.deepEqual(claude.sessions.at(-1)?.received,['write:'+query]);
  assert.equal(await val(page,form),main);
  await selectSideModel(page,'claude','claude-opus-5-5','low');
  await page.fill('[data-side-input]','简短地重新解释');
  await page.click('[data-side-submit]:enabled');
  const read = async () => (await admin.call('thread.get',{threadId:s.id})).thread;
  await until(async()=> (await read()).effort==='low', '当前侧聊单独切换推理强度');
  await page.visible(button+'[data-current-effort=low]:enabled');
  await selectSideModel(page,'codex','gpt-5.5','high');
  await page.visible('[data-side-next-model]');
  await page.fill('[data-side-input]','换一个角度解释');
  await page.click('[data-side-submit]:enabled');
  await until(async()=> (await read()).driverId==='codex', '只切侧聊的提供方');
  await page.visible(button+'[data-current-effort=high]:enabled');
  const after = await read();
  assert.deepEqual([after.model,after.effort,after.sideOf],['gpt-5.5','high',parent]);
  const carried = codex.sessions.at(-1).received.join(' ');
  assert.ok(carried.includes('换一个角度解释') && carried.includes(query));
  assert.ok(!carried.includes('查看项目') && !carried.includes('解释这里的边界') && !carried.includes('这是主对话草稿'));
  assert.equal(await val(page,form),main);
  const original = (await admin.call('thread.get',{threadId:parent})).thread;
  assert.deepEqual([original.driverId,original.model,original.effort,original.mode],[initial.driverId,initial.model,initial.effort,initial.mode]);
  await page.click(width > 900 ? '[data-close-panel]' : '[data-hide-tool]');
  if (width === 1280) {
    await page.click('.m-app__palette');
    await page.fill('.m-palette [role=combobox]','侧聊');
    const match = '[data-command="thread:' + s.id + '"]';
    await page.visible(match);
    await page.click(match);
    await page.visible('[data-side-chat] [data-related-log="'+s.id+'"]');
    assert.equal(await val(page,form),main);
    await page.click('[data-side-new]:enabled');
    await page.wait(()=>!location.hash.includes('side=') && !document.querySelector('[data-related-log]'),'切到空白侧聊');
    await page.visible('[data-side-input]');
    await page.click('[data-close-panel]');
  }
  console.log(JSON.stringify({width,sideModel:true,mainUntouched:true,independentHistory:true}));
}

async function tools(page, width, parent, admin, site, root) {
  const mobile = width < 900;
  const close = mobile ? '[data-hide-tool]' : '[data-close-panel]';
  const addr = 'http://127.0.0.1:' + site.address().port + '/preview/' + width;
  const text = '查看项目 ' + addr;
  let requests = 0;
  const count = req => { if (req.url === '/preview/' + width) requests++; };
  site.on('request', count);
  await admin.call('thread.send',{threadId:parent, text, clientMessageId:randomUUID()});
  await page.visible('a[data-chat-url]');
  assert.equal(requests,0);
  await go(page,'/settings?panel=browser');
  await page.visible('#browser-home');
  await choose(page,'[data-setting=browserLinks] select','side');
  await choose(page,'[data-setting=browserSize] select','auto');
  await go(page,'/threads/'+parent);
  await page.visible('a[data-chat-url]');
  assert.equal(requests,0);
  await page.evaluate(() => {
    window.addEventListener('message',e => {
      if (e.source === document.querySelector('.m-webpane iframe')?.contentWindow && e.data?.fixture) {
        window.testPageWidth = e.data.width;
      }
    });
  });
  await page.click('a[data-chat-url]');
  await page.visible('[data-browser-pane] iframe');
  await page.wait(() => window.testPageWidth > 0, '回环网页报告宽度');
  let px = await page.evaluate(() => window.testPageWidth);
  assert.ok(mobile ? px < 400 : px >= 1024, String(px));
  await page.wait(() => {
    const root = document.querySelector('[data-browser-pane]');
    const targets = [...root.querySelectorAll('.m-side-tools > *')].map(el=>el.getBoundingClientRect());
    return Math.max(...targets.map(n=>n.top+n.height/2))-Math.min(...targets.map(n=>n.top+n.height/2)) < 3;
  },'浏览器导航和尺寸同一排');
  await snapshot(page,width + '-browser-auto');
  for (const [size,target] of [['desktop',1280],['mobile',390],['tablet',768]]) {
    await choose(page,'[data-browser-size]',size);
    await until(async () => await page.evaluate(() => window.testPageWidth) === target, '视口 ' + size);
    assert.ok(await page.evaluate(() => {
      const panel = document.querySelector('.m-webpane__viewport');
      return panel.scrollWidth <= panel.clientWidth + 1;
    }));
  }
  await choose(page,'[data-browser-zoom]','1');
  await page.wait(() => document.querySelector('.m-webpane__viewport').scrollWidth >= 768, '原尺寸');
  await choose(page,'[data-browser-zoom]','0');
  if (!mobile) {
    await page.click('[data-expand-panel]');
    await page.visible('[data-expand-panel][aria-pressed=true]');
    await page.wait(() => document.querySelector('.m-webpane__viewport').clientWidth > 768, '放大浏览器');
    await page.click('[data-expand-panel]');
  }
  await choose(page,'[data-browser-size]','fit');
  await page.wait(() => window.testPageWidth === document.querySelector('.m-webpane__viewport').clientWidth,'使用实际栏宽');
  assert.equal(requests,1);
  assert.equal(await page.evaluate(() => document.querySelector('.m-webpane iframe').getAttribute('sandbox')), 'allow-forms allow-scripts');
  await page.click(close);
  await page.wait(() => !document.querySelector('[data-browser-pane]'),'收起浏览器');
  site.off('request',count);
  for (const [file,line] of [['README.md','修订说明'], ['src/a.js','console.log(2)'],['src/other.js','let foo = 3;'],['src/new.js','let foo = 4;']]) {
    writeFileSync(join(root,file),line+'\n');
  }
  if (mobile) await page.click('[data-workspace-menu]');
  await page.click(tool('diff'));
  await page.visible('[data-side-diff] .m-review__diff');
  const selected = () => page.evaluate(() => document.querySelector('.m-side-diff__list [aria-pressed=true]')?.title);
  const a = await selected();
  await page.click('[data-diff-next]');
  await until(async () => (await selected()) !== a, '下一个变更文件');
  const second = await selected();
  await page.fill('[data-diff-search]','src/OTHER');
  await until(async () => (await selected()) === 'src/other.js', '按文件路径筛选');
  assert.equal(await page.evaluate(()=>document.querySelector('[data-diff-next]').disabled),true);
  await page.fill('[data-diff-search]','-none');
  await page.wait(()=>!document.querySelector('.m-side-diff .m-review__diff'),'筛选为空不显示旧内容');
  await select(page, '[data-diff-search]');
  await page.fill('[data-diff-search]', ' ');
  await until(async () => (await selected()) === second, '清除筛选后恢复选中文件');
  await snapshot(page,width + '-diff');
  await page.click('[data-diff-list]');
  await page.wait(() => !document.querySelector('.m-side-diff__list') && !!document.querySelector('.m-side-diff .m-review__diff'), '收起文件列表');
  if (!mobile) {
    await page.click('[data-expand-panel]');
    await page.click('[data-diff-toggle]');
    await page.visible('[data-layout=split]');
    await snapshot(page,width + '-diff-split');
    await page.click('[data-expand-panel]');
  }
  await page.click(close);
  await page.wait(() => !document.querySelector('[data-side-diff]'), '收起变更');
  console.log(JSON.stringify({width,desktopViewport:px, browserRequests:requests, diff:true}));
}

await temporary(async dir => {
  const codex = agent('codex');
  const claude = agent('claude');
  const app = createApp({ dataDir: join(dir,'db'), staticDir: resolve(values.dist ?? 'apps/web/dist'),
    knownBinaries:['codex','claude','opencode'], idleReclaim:false, adapters:new Map([['codex',codex],['claude',claude]]) });
  const browser = chrome(dir, {deviceScaleFactor:2});
  const site = createServer((req,res) => {
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.setHeader('Cache-Control','no-store');
    res.end('<!doctype html><meta name="viewport" content="width=device-width"><style>body{font:18px system-ui;background:#F1F7F6;margin:0;color:#0C3331}article{background:white;padding:3em}main{display:grid;grid-template-columns:repeat(3,1fr);gap:1em;margin:2em}h1{margin:1em} @media(max-width:700px){main{grid-template-columns:1fr;margin:1em}article{padding:1.1em}body{font-size:15px}}</style><h1>项目预览</h1><main><article>待处理</article><article>进行中</article><article>已完成</article></main><script>function reportSize(){parent.postMessage({fixture:true,width:innerWidth},"*")} new ResizeObserver(reportSize).observe(document.documentElement);addEventListener("resize", reportSize);addEventListener("load",()=>requestAnimationFrame(reportSize))</script>');
  });
  await new Promise((resolve,reject) => site.once('error',reject).listen(0,'127.0.0.1',resolve));
  let checks = 0;
  app.ctx.discover = async () => { checks++; throw new Error('不应在打开设置或选择模型时执行检测'); };
  let admin, page;
  try {
    const {url} = await app.listen(0);
    admin = createLiveTransport({url:url.replace('http:', 'ws:') + '/rpc'});
    const projectRoot = realpathSync(makeRepo(dir,'对话项目'));
    for (const width of [1280,320]) {
      const {thread} = await admin.call('thread.create', { title:'同名对话', driverId:'codex', command:['codex'],
        mode:'supervised',projectRoot });
      page = await browser.page(url + '/#/settings?panel=chat', width < 900, {width, height:width === 320 ? 568 : 860});
      await page.visible('[data-find-settings]');
      const reset = '[data-clear-model]';
      if (width === 320) await page.click(reset);
      await providers(page, width, thread.id);
      assert.equal(checks, 0);
      assert.equal((await admin.call('thread.get',{threadId:thread.id})).thread.driverId, 'codex');
      await raceDraft(page,width,admin,thread.id);
      await tools(page, width, thread.id, admin, site, projectRoot);
      await quoteReply(page,width,thread.id,admin,codex);
      await side(page, width, thread.id, admin, codex);
      await sideModels(page,width,thread.id,admin,claude,codex);
      if (width === 1280) await checkChatFamily(page, thread.id, admin, snapshot);
      console.log(JSON.stringify({width, providers:true, side:true, automaticChecks:checks}));
      if (width===320) {
        const route = url + '/#/threads/' + thread.id;
        page = await browser.page(route, true, {width:320,height:480});
        await checkRoles(page, '320-short-roles');
        await page.click('.m-role-dialog .m-dialog__header button');
        await page.evaluate(() => localStorage.setItem('marina.device.v1', JSON.stringify({locale:'en'})));
        for (const [w,h] of [[320,480],[568,320]]) {
          page = await browser.page(route, true, {width:w,height:h});
          await checkRoles(page, w+'-roles-en', true);
          await page.click('dialog[open] [data-role-choice=side]');
          await page.visible('[data-side-input]');
        }
      }
    }
  } catch (error) {
    if (page) {
      console.error(await page.evaluate(() => [location.hash,window.testPageWidth,document.querySelector('[data-browser-pane] iframe')?.clientWidth,document.activeElement?.outerHTML?.slice(0,160),
        ...[...document.querySelectorAll('[role=alert]')].map(el => el.innerText.slice(0,140))]));
      if (values.screenshots) writeFileSync(join(values.screenshots,'workspace-error.png'), await page.screenshot());
    }
    throw error;
  } finally {
    site.close();
    site.closeAllConnections();
    admin?.dispose();
    await Promise.all([browser.close(),app.close()]);
  }
});
