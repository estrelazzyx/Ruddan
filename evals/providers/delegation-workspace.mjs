// 临时 Git 仓库和模拟驱动，检查的目录取自真正收到命令的会话。
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { jobHost } from '../../apps/server/test/job-host.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';

const panel = ':is(dialog.m-task-sheet[open],[data-workspace-panel=tasks])';
const locationPicker = '[data-task-location]';
const submit = '[data-task-submit]:enabled';
const continueTask = '[data-task-action=retry]:enabled';
const issue = '[data-task-install-pending]';

async function open(page) {
  const details = '.m-thread__actions button[aria-pressed][aria-expanded]:is([title="对话详情"],[title="Thread details"])';
  await page.visible(details);
  if (await page.evaluate(s=>document.querySelector(s).getAttribute('aria-expanded') === 'false',details)) {
    await page.click(details);
  }
  await page.click('[data-tasks-open]');
  await page.visible(panel+' [data-task-prompt]');
}

async function capture(page,anchor,name) {
  await page.evaluate(selector=>document.querySelector(selector).scrollIntoView({block:'center'}),anchor);
  const overflow=await page.evaluate(()=>[...document.querySelectorAll(
    '.m-tasks,.m-task__content,.m-task-controls,.m-task-create,.m-install,dialog[open],.m-install-dialog pre')]
    .filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+1).map(el=>el.className));
  assert.deepEqual(overflow,[]);
  const images=process.env.MARINA_JOURNEY_IMAGES;
  if (images) {
    mkdirSync(images,{recursive:true});
    writeFileSync(join(images,name+'.png'),await page.screenshot());
  }
}

it('FR-ORG-01/08/10 · 1280 选择主工作树、项目根和新工作树，320 安装确认后继续原尝试',async t=>{
  const host=await jobHost(t,{staticDir:resolve('apps/web/dist')});
  const {url}=await host.app.listen(0);
  const dir=join(host.dir,'browser');
  mkdirSync(dir);
  const browser=chrome(dir);
  const jobs=thread=>host.app.orchestrator.delegation.list(thread.id).tasks;
  const session=id=>[...host.claude.sessions,...host.codex.sessions].find(s=>s.input.threadId===id);
  try {
    const {thread}=await host.call('thread.create',{driverId:'claude',command:['claude'],projectRoot:host.repo,
      title:'复核发布内容',worktree:'new'});
    writeFileSync(join(thread.cwd,'README.md'),'主工作树未提交的内容');
    writeFileSync(join(host.repo,'README.md'),'项目根的另一份改动');
    const desktop=await browser.page(url+'/#/threads/'+thread.id);
    await open(desktop);
    for (const [location, expected] of [['parent','主工作树未提交的内容'],['root','项目根的另一份改动'],['new','hello']]) {
      if (location!=='parent') await desktop.click('[data-task-new]');
      await desktop.visible(locationPicker);
      if (location==='parent') {
        assert.equal(await desktop.evaluate(s=>document.querySelector(s).value,locationPicker),location);
      } else {
        await desktop.evaluate((s,choice)=>{
          const el=document.querySelector(s);
          el.value=choice;
          el.dispatchEvent(new Event('change',{bubbles:true}));
        },locationPicker,location);
      }
      if (location!=='new') assert.ok((await desktop.evaluate(()=>document.querySelector('[data-task-folder]').innerText))
        .includes(location==='parent'?thread.cwd:host.repo));
      await desktop.fill('[data-task-prompt]','复核版本 '+location);
      await capture(desktop,locationPicker,'1280-'+location);
      await desktop.click(submit);
      const done=()=>jobs(thread).find(item=>item.worktree===location && item.state==='completed');
      await until(()=>!!done(),'委派完成 '+location);
      const task=done();
      await desktop.visible('[data-task="'+task.taskId+'"][data-state=completed]');
      const worker=session(task.childThreadId);
      assert.deepEqual(worker.received,['write:复核版本 '+location]);
      assert.equal(readFileSync(join(worker.input.cwd,'README.md'),'utf8').trim(),expected);
      assert.equal(worker.input.mode,'supervised');
    }

    const root=await host.create();
    const phone=await browser.page(url+'/#/threads/'+root.id,true,{width:320,height:640});
    const setup=value=>writeFileSync(join(host.repo,'marina.json'),JSON.stringify({
      install:[process.execPath,'-e',`require('node:fs').appendFileSync('setup.txt','${value}')`],
    }));
    setup('first');
    await phone.fill('.m-composer__textarea:enabled','保留主对话的草稿');
    await open(phone);
    await phone.fill('[data-task-prompt]','先安装再执行');
    await phone.click('[data-task-worktree]');
    await phone.click(submit);
    await phone.visible(issue);
    const task=jobs(root)[0];
    const child=host.app.orchestrator.getThread(task.childThreadId);
    const marker=join(child.cwd,'setup.txt');
    assert.ok(task.waitingForInstall);
    assert.equal(session(child.id),undefined);
    assert.equal(await phone.evaluate(()=>!!document.querySelector('[data-task-message],[data-task-action=retry],[data-task] .m-task-log')),false);
    await phone.visible('[data-install-review]');
    await capture(phone,issue,'320-waiting');
    assert.ok(await phone.evaluate(()=>{
      const rect=document.querySelector('[data-install-review]').getBoundingClientRect();
      return rect.top>=0 && rect.bottom<=innerHeight;
    }),'320 宽当前卡片中的核对按钮完整可见');
    await phone.click('[data-install-review]');
    await phone.visible('[data-install-confirm]');
    await capture(phone,'.m-install-dialog pre','320-first');
    setup('second');
    await phone.click('[data-install-confirm]');
    await phone.wait(()=>!document.querySelector('[data-install-confirm]'),'命令改变后关闭旧弹窗');
    const current=await host.call('workspace.installInfo',{threadId:child.id});
    assert.equal(current.approved,false);
    assert.equal(existsSync(marker),false);
    await phone.click('[data-install-review]:enabled');
    await phone.wait(()=>document.querySelector('.m-install-dialog pre')?.innerText.includes('second'),'必须看到新命令');
    await phone.click('[data-install-confirm]');
    await phone.visible(continueTask);
    const approved=await phone.evaluate(()=>document.querySelector('[data-task]').innerText);
    assert.match(approved,/命令已批准/);
    assert.doesNotMatch(approved,/待确认安装|请在本机核准|等待第一条消息/);
    await capture(phone,continueTask,'320-continue');
    assert.equal(session(child.id),undefined);
    assert.equal(existsSync(marker),false);
    await phone.click(continueTask);
    await phone.visible('[data-task][data-state=completed]');
    const finished=jobs(root)[0];
    assert.equal(finished.taskId,task.taskId);
    assert.deepEqual(finished.attempts.map(a=>a.id),[task.attempts[0].id]);
    assert.equal(readFileSync(marker,'utf8'),'second');
    assert.deepEqual(session(child.id).received,['write:先安装再执行']);
    assert.equal(await phone.evaluate(()=>document.querySelector('.m-composer__textarea').value),'保留主对话的草稿');
    await capture(phone,'[data-task][data-state=completed]','320-completed');
  } finally {await browser.close();}
});
