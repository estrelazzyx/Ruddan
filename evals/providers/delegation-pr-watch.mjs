// FR-GIT-05、FR-ORG-01/03。临时 Git 项目、真实委派关系和本机审批，代码平台与智能体均为模拟。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { it } from 'node:test';
import { jobHost } from '../../apps/server/test/job-host.ts';
import { git } from '../../apps/server/src/workspace/test-helpers.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';

const images = process.env.MARINA_JOURNEY_IMAGES;
async function capture(page, selector, name) {
  await page.evaluate(s => document.querySelector(s).scrollIntoView({block: 'center'}), selector);
  const overflow = await page.evaluate(() => ['[data-pr-watch]','.m-pr','.m-review','html'].filter(s => {
    const el = document.querySelector(s);
    return !el || el.scrollWidth > el.clientWidth + 1;
  }));
  assert.deepEqual(overflow, []);
  if (images) {
    mkdirSync(images, {recursive:true});
    writeFileSync(join(images,name + '.png'),await page.screenshot());
  }
}

it('FR-GIT-05 · 子对话的 PR 在本机明确选择主对话接收，触发一次后从桌面停止',async t => {
  let reads=0;
  const host = await jobHost(t,{staticDir:resolve('apps/web/dist'), readWatchedPr:async pr=>{
    reads++;
    return {...pr,hasConflicts:true,snapshot:{...pr.snapshot,id:randomUUID(),at:Date.now()}};
  }});
  const title = '发布前检查 · ' + 'R'.repeat(85);
  const {thread:parent} = await host.call('thread.create',{
    driverId:'claude',command:['claude'],projectRoot:host.repo,title,
  });
  const {task} = await host.call('delegation.create',{threadId:parent.id,driverId:'codex',worktree:'new',
    prompt:'给出方案',commandId:randomUUID()});
  const list = () => host.app.orchestrator.delegation.list(parent.id).tasks;
  await until(()=>list().some(r=>r.taskId===task.taskId && r.state==='completed'),'子任务结束');
  const child = list()[0].childThreadId;
  const head = git(host.repo,['rev-parse','HEAD']).trim();
  const pr = {id:'19',title:'检查改动',url:'https://github.com/example/demo/pull/19',state:'open',checks:'pending',
    hasConflicts:false,snapshot:{id:'s1',head,baseBranch:'main',at:Date.now(),comments:[],checks:[],incomplete:[]}};
  host.app.orchestrator.store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(child,JSON.stringify(pr));
  const status = () => host.call('git.prWatch',{threadId:child,url:pr.url,action:'status'});
  const {url}=await host.app.listen(0);
  const dir=join(host.dir,'pr-browser');
  mkdirSync(dir);
  const browser=chrome(dir);
  const ready=async page=> {
    await page.visible('[data-watch-start]');
    const bottom = await page.evaluate(()=>{
      const el=document.querySelector('[data-watch-start]');
      const r=el.getBoundingClientRect();
      return {visible:el.contains(document.elementFromPoint(r.left+r.width/2,r.bottom-3)),bottom:Math.ceil(r.bottom),height:innerHeight};
    });
    assert.ok(bottom.visible,'监视按钮下沿应能触达 '+JSON.stringify(bottom));
  };
  try {
    const address=url+'/#/review/'+child;
    const phone=await browser.page(address,true,{width:320,height:640});
    await phone.visible('[data-pr-watch=off] [data-watch-options]');
    const link=await phone.evaluate(()=>{
      const target=document.querySelector('[data-watch-parent] a');
      return [target.getAttribute('href'),target.textContent];
    });
    assert.deepEqual(link,['#/threads/'+parent.id,title]);
    await phone.click('[data-watch-options]');
    await capture(phone,'[data-watch-options]','pr-watch-320');
    await ready(phone);
    assert.equal((await status()).state,'off');
    assert.equal(reads,0);
    assert.equal(host.claude.sessions.length,0);
    await phone.click('[data-watch-start]');
    await phone.visible('[data-pr-watch=watching] [data-watch-stop]');
    assert.equal((await status()).wakeParent.threadId,parent.id);
    await host.app.ctx.prWatch.tick();
    await until(()=>host.claude.sessions[0]?.received.some(m=>m.includes('PR 自动监视')),'主对话收到提醒');
    assert.deepEqual(host.codex.sessions[0].received,['write:给出方案']);
    assert.equal(host.claude.sessions[0].input.threadId,parent.id);
    assert.equal(host.claude.sessions[0].received.length,1);
    assert.match(host.claude.sessions[0].received[0],/PR #19/);
    const desktop=await browser.page(address);
    await desktop.visible('[data-pr-watch=watching] [data-watch-stop]');
    await capture(desktop,'[data-watch-stop]','pr-watch-1280');
    await desktop.click('[data-watch-stop]');
    await desktop.visible('[data-pr-watch=off] [data-watch-options]');
    await host.app.ctx.prWatch.tick();
    assert.equal(reads,1);
    await desktop.click('[data-watch-parent] a');
    await until(()=>desktop.evaluate(id=>location.hash==='#/threads/'+id,parent.id),'回到主对话');
    await desktop.visible('.m-composer__textarea');
    await desktop.evaluate(()=>localStorage.setItem('marina.device.v1',JSON.stringify({locale:'en'})));
    const english=await browser.page(address,true,{width:375,height:812});
    await english.click('[data-watch-options]');
    await capture(english,'[data-watch-options]','pr-watch-375');
    await ready(english);
    assert.match(await english.evaluate(()=>document.querySelector('[data-watch-start]').textContent),/parent/i);
    assert.equal((await status()).state,'off');
    assert.equal(reads,1);
  } finally { await browser.close(); }
});
