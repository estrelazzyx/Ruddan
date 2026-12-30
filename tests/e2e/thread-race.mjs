// FR-ORG-12. 正式入口和真实工作树。两个提供方均为假驱动，唯一的推送目标是临时裸仓。
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createApp } from '../../apps/server/src/app.ts';
import { git, makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { FakeAdapter, FAKE_CAPABILITIES } from '../../apps/server/test/fake-adapter.ts';
import { createLiveTransport } from '../../apps/web/src/lib/live-transport.ts';
import { temporary } from '../../evals/perf/host.mjs';
import { chrome, until } from './chrome.mjs';
import { pairDevice, verifyWidth } from './cross-environment-inbox.mjs';
import { route } from './loopback-route.mjs';

const {values} = parseArgs({options:{dist:{type:'string'},screenshots:{type:'string'}}});
const site = resolve(values.dist ?? 'apps/web/dist');
if (values.screenshots) mkdirSync(values.screenshots,{recursive:true});
const read = (cwd,...args) => git(cwd,args).trim();
const edit = '求和函数改为两个参数，保留调用示例。';
const draft = '父对话草稿不会作为竞速任务发送。';
const picker = id => '[data-race-lane="' + id + '"] [data-race-pick]';
const text = (page,selector) => page.evaluate(s=>document.querySelector(s)?.textContent,selector);
const exists = (page,selector) => page.evaluate(s=>!!document.querySelector(s),selector);
const steps = [];
const variants = {
  claude:'export function sum(a, b) {\n  return a + b;\n}\n',
  codex:'export const sum = (a, b) => a + b;\n',
};

function fake(id,root,started) {
  const driver = Object.assign(new FakeAdapter(),{id,capabilities:{...FAKE_CAPABILITIES,
    supportsModelSelection:true,supportsTurnModel:true,supportsTurnEffort:true}});
  const start = driver.startSession.bind(driver);
  driver.startSession = (input,emit) => {
    const session = start(input,emit);
    const send = session.write.bind(session);
    session.write = (body,...args) => {
      const cwd = realpathSync(input.cwd);
      assert.notEqual(cwd,root);
      assert.equal(realpathSync(read(cwd,'rev-parse','--path-format=absolute','--git-common-dir')),join(root,'.git'));
      assert.equal(body,edit);
      started.push({id,cwd,base:read(cwd,'rev-parse','HEAD')});
      writeFileSync(join(cwd,'src/a.js'),variants[id]);
      if (id === 'claude') git(cwd,['commit','-qam','Claude candidate']);
      else writeFileSync(join(cwd,'example.js'),'console.log(sum(1, 2));\n');
      send(body,...args);
    };
    return session;
  };
  return driver;
}

async function snap(page,name) {
  await verifyWidth(page);
  const wide = await page.evaluate(()=>[...document.querySelectorAll(
    '.m-race-box,.m-race-form,.m-tasks,[data-workspace-panel=tasks],dialog[open] .m-sheet__body')]
    .filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+1)
    .map(el=>[el.className,el.clientWidth,el.scrollWidth]));
  assert.deepEqual(wide,[],name + ' 面板横向溢出');
  if (values.screenshots) writeFileSync(join(values.screenshots,page.width+'-'+name+'.png'),await page.screenshot());
  steps.push(name);
  console.log(JSON.stringify({name,width:page.width}));
}

async function open(page) {
  await page.visible('.m-thread h1[title]');
  const detail = '.m-thread__actions button[aria-expanded]:is([title="对话详情"],[title="Thread details"])';
  await page.visible(detail);
  if (await page.evaluate(s=>document.querySelector(s).getAttribute('aria-expanded')!=='true',detail)) await page.click(detail);
  await page.click('[data-tasks-open]');
  await page.click('[data-race-open]');
}

async function startRace(page,started) {
  await page.fill('.m-composer__textarea:enabled',draft);
  await open(page);
  await page.fill('[data-race-prompt]',edit);
  await page.fill('[data-race-title]','对比两种求和实现');
  for (const n of [0,1]) await page.visible('[data-race-candidate="' + n + '"] [data-model-picker]');
  await snap(page,'create');
  await page.click('[data-race-start]:enabled');
  await page.visible('[data-race-confirm-start]:enabled');
  assert.equal(started.length,0);
  assert.match(await text(page,'[data-race-review]'),/2|两/);
  await snap(page,'cost-review');
  await page.click('[data-race-confirm-start]:enabled');
  await page.visible('[data-race-id]');
}

async function compare(page,lane) {
  await page.click('[data-race-compare]:enabled');
  await page.visible(picker(lane.taskId)+':enabled');
  await page.click(picker(lane.taskId)+':enabled');
  await page.visible('[data-race-diff]');
  await selectOption(page,'[data-race-file]','src/a.js');
  await until(async()=>{
    const body = await text(page,'[data-race-diff]');
    return body?.includes('export const sum') && body.includes('export function sum');
  },'从同一版本对比两份真实代码');
  await page.evaluate(()=>document.querySelector('[data-race-diff]').scrollIntoView({block:'center'}));
}

async function permission(browser,url,admin,ref,lane,role,width) {
  const page = {...await browser.page(url+'/#/threads/'+ref.threadId,true,{width,height:width===320?568:812}),width};
  await pairDevice(page,{admin},'.m-join',role);
  await open(page);
  await compare(page,lane);
  assert.equal(await exists(page,'[data-race-plan],[data-race-publish],[data-race-remote]'),false);
  if (role === 'viewer') assert.equal(await exists(page,'[data-race-new],[data-race-start]'),false);
  else await page.visible('[data-race-new]');
  await snap(page,role);
}

async function preview(page) {
  await page.click('[data-race-plan]:enabled');
  await page.visible('[data-race-publish]:enabled');
  await page.evaluate(()=>document.querySelector('[data-race-publish]').scrollIntoView({block:'center'}));
}

// 与其他回环用例一致，原生下拉框使用实际选项和 change 事件，操作按钮均用鼠标或触屏。
async function selectOption(page,selector,value) {
  await page.visible(selector+':enabled');
  await page.evaluate((s,v)=>{
    const select=document.querySelector(s);
    const target=[...select.options].find(option=>option.value===v && !option.disabled);
    if (!target) throw new Error('未提供可用的选项 '+v);
    select.focus();
    select.value=target.value;
    select.dispatchEvent(new Event('change',{bubbles:true}));
  },selector,value);
  await until(()=>page.evaluate((s,v)=>document.querySelector(s)?.value===v,selector,value),'更新选项');
}

await temporary(async directory => {
  // Keep global URL rewrites, signing and hooks out of the disposable repository.
  const config = join(directory,'file-only.gitconfig');
  writeFileSync(config,'[protocol]\n  allow = never\n[protocol "file"]\n  allow = always\n');
  process.env.GIT_CONFIG_NOSYSTEM='1';
  process.env.GIT_CONFIG_GLOBAL=config;
  const root = realpathSync(makeRepo(directory,'竞速样例'));
  const bare = join(directory,'local-only.git');
  const marker = join(directory,'pushes');
  const hook = join(root,'.git','hooks','pre-push');
  git(root,['init','-q','--bare',bare]);
  git(root,['remote','add','origin',bare]);
  writeFileSync(hook,'#!/bin/sh\necho hit >> "' + marker + '"\n');
  chmodSync(hook,0o755);
  const started = [];
  const adapters = new Map(Object.keys(variants).map(id=>[id,fake(id,root,started)]));
  const app = createApp({dataDir:join(directory,'data'),staticDir:site,knownBinaries:[],idleReclaim:false,
    remoteBind:'127.0.0.1',remotePort:0,adapters});
  const routeToLocal = await route();
  let admin, browser, page;
  try {
    const local = await app.listen(0);
    const paired = await app.remote.listen();
    routeToLocal.connect(Number(new URL(local.url).port));
    admin = createLiveTransport({url:local.url.replace('http:','ws:')+'/rpc'});
    const {thread} = await admin.call('thread.create',{title:'竞速主对话',driverId:'claude',command:['claude'],
      projectRoot:root,worktree:'root',mode:'supervised'});
    const threadId = thread.id;
    const list = async () => (await admin.call('race.list',{threadId})).races;
    const source = read(root,'rev-parse','HEAD');
    const screen = routeToLocal.url+'/#/threads/'+threadId;
    browser = chrome(directory);
    page = {...await browser.page(screen,false,{width:1280,height:880}),width:1280};
    await startRace(page,started);
    await until(async()=> (await list())[0]?.state==='finished','两个独立工作树的输出');
    const [race] = await list();
    assert.equal(await page.evaluate(()=>document.querySelector('.m-composer__textarea').value),draft);
    assert.equal(race.lanes.length,2);
    assert.deepEqual(started.map(s=>s.id).sort(),['claude','codex']);
    assert.equal(new Set(started.map(s=>s.cwd)).size,2);
    assert.ok(started.every(s=>s.base===source));
    const ref = {threadId,raceId:race.raceId};
    const row = race.lanes.find(l=>l.driverId==='codex');
    const cwd = started.find(s=>s.id==='codex').cwd;
    const branch = 'ruddan/race-'+race.raceId;
    const free = () => {
      assert.equal(read(root,'branch','--list',branch),'');
      assert.equal(read(bare,'branch','--list',branch),'');
    };
    const data = await admin.call('race.compare',ref);
    assert.equal(data.lanes.filter(l=>l.eligible).length,2);
    assert.deepEqual(data.lanes.map(l=>l.includesUncommitted).sort(),[false,true]);
    await compare(page,row);
    await snap(page,'compare');
    assert.equal(await page.evaluate(()=>document.querySelector('[data-race-remote]').value),'','默认仅本地');
    await preview(page);
    assert.doesNotMatch(await text(page,'[data-race-preview]'),/origin|pre-push/);
    assert.ok((await text(page,'[data-race-preview]')).includes(branch));
    await snap(page,'local-plan');
    await page.click('[data-race-cancel]:enabled');
    await page.wait(()=>!document.querySelector('[data-race-publish]'),'取消后放弃票据');
    free();
    await preview(page);
    writeFileSync(join(cwd,'src/a.js'),variants.codex.replace('a + b','a - b'));
    await page.click('[data-race-publish]:enabled');
    await page.visible('[data-race-error]');
    await snap(page,'changed');
    free();
    writeFileSync(join(cwd,'src/a.js'),variants.codex);
    const remote = 'http://127.0.0.1:'+paired.port;
    await permission(browser,remote,admin,ref,row,'viewer',375);
    await permission(browser,remote.replace('127.0.0.1','localhost'),admin,ref,row,'controller',320);
    await compare(page,row);
    await selectOption(page,'[data-race-remote]','origin');
    await preview(page);
    const summary = await text(page,'[data-race-preview]');
    assert.match(summary,/pre-push/);
    assert.match(summary,/origin/);
    assert.ok(summary.includes(branch));
    await snap(page,'remote-plan');
    free();
    routeToLocal.pauseDownload();
    await page.click('[data-race-publish]:enabled');
    await page.visible('[data-race-publish]:disabled');
    await until(async()=> (await list())[0]?.published?.remoteState==='sent','已提交且已推至临时裸仓');
    assert.equal(await exists(page,'[data-race-published]'),false);
    routeToLocal.disconnect();
    routeToLocal.connect(Number(new URL(local.url).port));
    await page.evaluate(()=>location.reload());
    await open(page);
    await page.visible('[data-race-published]');
    await page.visible('[data-race-diff]');
    await page.visible('[data-race-compare]:enabled');
    assert.equal(await exists(page,'[data-race-publish],[data-race-plan]'),false);
    assert.ok((await text(page,'[data-race-published]')).includes(branch));
    await page.evaluate(()=>document.querySelector('[data-race-published]').scrollIntoView({block:'center'}));
    await snap(page,'published');
    const [finished] = await list();
    assert.equal(finished.published.taskId,row.taskId);
    assert.equal(finished.published.branch,branch);
    assert.equal(read(root,'rev-parse',branch),finished.published.head);
    assert.equal(read(bare,'rev-parse',branch),finished.published.head);
    assert.equal(read(bare,'show',branch+':src/a.js'),variants.codex.trim());
    assert.equal(read(bare,'show',branch+':example.js'),'console.log(sum(1, 2));');
    assert.equal(read(root,'rev-parse','HEAD'),source);
    assert.equal(read(root,'status','--porcelain'),'');
    assert.equal(readFileSync(marker,'utf8'),'hit\n');
    const events=app.orchestrator.readEvents(threadId,1,app.orchestrator.getThread(threadId).lastSeq);
    const results=events.map(event=>event.payload).filter(p=>p.type==='notice' && p.message.includes(branch));
    assert.equal(results.length,1,'成功推送只给父对话一条最终回执');
    assert.match(results[0].message,/已推送/);
    assert.equal(started.length,2);
    assert.equal((await list()).length,1);
    console.log(JSON.stringify({passed:steps.length,starts:started.length,pushes:1,receipts:results.length,network:'loopback-only',
      changedContentRejected:true,lostReceiptRecovered:true,remote:'temporary-bare',published:'codex'}));
  } catch(error) {
    if (page) {
      try {
        console.error(await page.evaluate(()=>({body:document.body.innerText.slice(-920),
          race:[...document.querySelectorAll('*')].flatMap(el=>el.getAttributeNames().filter(name=>name.startsWith('data-race')))})));
        if (values.screenshots) writeFileSync(join(values.screenshots,'failed.png'),await page.screenshot());
      } catch { /* 原错误优先 */ }
    }
    throw error;
  } finally {
    routeToLocal.close();
    admin?.dispose();
    await Promise.all([browser?.close(),app.close()]);
  }
});
