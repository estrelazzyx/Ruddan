/** 真实 Web、RPC、SQLite 与内存驱动，验证输入动作到回合的边界。 */
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { it } from 'node:test';
import { FakeSession } from '../../apps/server/test/fake-adapter.ts';
import { jobHost } from '../../apps/server/test/job-host.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';

const staticDir = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
const field = '.m-composer__textarea';
const home = '.m-start .m-create__body textarea';
const send = '.m-composer__row button:enabled';
const mode = '[data-work-mode]';
const picker = '.m-composer [data-model-picker]:enabled';
const getValue = (page, sel) => page.evaluate(s => document.querySelector(s)?.value,sel);
const replace = async (page,sel,text) => {
  await page.visible(sel);
  await page.evaluate(s => document.querySelector(s).select(),sel);
  await page.fill(sel,text);
};
const snapshot = async (page, name, width) => {
  if (process.env.MARINA_MODEL_IMAGES) {
    writeFileSync(join(process.env.MARINA_MODEL_IMAGES, 'work-' + name + '-' + width + '.png'), await page.screenshot());
  }
};
async function controls(page, selectors) {
  const issues = await page.evaluate(s => {
    const result = [];
    if (document.documentElement.scrollWidth > innerWidth) result.push('page');
    for (const key of s) {
      const el = document.querySelector(key);
      if (!el) {result.push('missing '+key);continue;}
      const r = el.getBoundingClientRect();
      if (r.left<0 || r.top<0 || r.right>innerWidth+1 || r.bottom>innerHeight+1 || r.width<36 || r.height<32 ||
        !el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) result.push([key,r.toJSON()]);
    }
    return result;
  },selectors);
  assert.deepEqual(issues,[]);
}

for (const width of [320,1280]) {
  it(width+'px · 首页与对话共享模式和指令，保留草稿、切换厂商、核对目标、修订及确认计划',async t=>{
    const f=await jobHost(t,{staticDir},['codex','claude']);
    // 测试驱动记录完整请求，响应仅展示模拟回答，避免把内部指令误当界面文案。
    t.mock.method(FakeSession.prototype, 'write', function(text,_images,_model,_effort,plan) {
      this.received.push('write:'+text);
      this.planFlags.push(!!plan);
      const reply = plan ? '1. 建立本地索引，增量更新变更文件。\n2. 断网查询时读取本地结果。\n3. 测试断网和冷启动，核对结果。' :
        '先检查检索入口和缓存策略，再验证断网时的搜索结果。';
      this.report({type:'text.delta',text:reply,...(plan?{plan:true}:{})});
      this.report({type:'usage',model:'claude-sonnet-5-6',inputTokens:10,outputTokens:25});
      this.finishTurn();
    });
    const {url}=await f.app.listen(0);
    const profile=join(f.dir,'chrome');
    mkdirSync(profile);
    const browser=chrome(profile);
    let p;
    try {
      p=await browser.page(url+'/#/inbox',width===320,{width,height:width===320?568:820});
      await p.visible(home);
      await p.visible('.m-start [data-model-picker][data-driver=codex]');
      await p.visible(mode);
      await replace(p,home,'/');
      await p.visible('[data-slash-command=plan]');
      assert.ok(await p.evaluate(()=>document.querySelectorAll('[data-slash-command]').length)>=10);
      await snapshot(p,'home-slash',width);
      await p.press('Escape');
      assert.equal(await getValue(p,home),'/');
      await p.wait(()=>!document.querySelector('[data-slash-menu]'),'收起指令');
      assert.equal(f.app.orchestrator.listThreads().length,0);
      const aim='让检索在离线时也能用';
      await replace(p,home,'/goal '+aim);
      await p.visible('[data-slash-command=goal]');
      if (width===320) await p.click('[data-slash-command=goal]'); else await p.press('Enter');
      await p.wait(()=>document.querySelector('[data-work-mode]')?.value==='goal','目标方式');
      assert.equal(await getValue(p,home),aim);
      assert.equal(f.app.orchestrator.listThreads().length,0);
      await snapshot(p,'home-goal',width);
      await controls(p,['.m-start-folder',mode,'.m-start [data-model-picker]','.m-start-send']);
      await p.click('.m-start-send:enabled');
      await p.visible('[data-goal-state=active]');
      await p.visible(picker);
      await snapshot(p,'goal',width);
      await controls(p,[mode,picker,'.m-composer__row button','[data-mention-open]','[data-goal-action=pause]']);
      assert.equal(f.codex.sessions.length,1);
      assert.match(f.codex.sessions[0].received[0],/Conversation goal/);
      await p.click('[data-goal-action=pause]');
      await p.visible('[data-goal-state=paused]');
      await p.click('[data-goal-action=resume]');
      await p.visible('[data-goal-state=active]');
      await p.click('[data-goal-action=finish]');
      await p.visible('[data-goal-state=completed]');
      await p.click('[data-goal-action=clear]');
      await p.wait(()=>!document.querySelector('[data-goal-state]'),'移除目标');
      await replace(p,field,'/');
      await p.visible('[data-slash-command=delegate]');
      assert.ok(await p.evaluate(()=>document.querySelectorAll('[data-slash-command]').length)>=16);
      await snapshot(p,'commands',width);
      await p.click('[data-slash-command=fix]');
      assert.match(await getValue(p,field),/复现/);
      assert.equal(f.codex.sessions[0].received.length,1);
      await replace(p,field,'/model 请继续优化');
      await p.click('[data-slash-command=model]');
      await p.click('[data-model-tab=claude]');
      await p.click('[data-model-id="claude-sonnet-5-6"]');
      await p.visible('[data-switch-selected=transfer]');
      assert.equal(await getValue(p,field),'请继续优化');
      assert.equal(await p.evaluate(()=>!!document.querySelector('dialog[open]')),false);
      assert.equal(f.claude.sessions.length,0);
      await snapshot(p,'handoff',width);
      assert.equal(await p.evaluate(()=>{
        const label=document.querySelector('.m-composer .m-model-button__name');
        return label.innerText.includes('5.6') && label.scrollWidth<=label.clientWidth+1;
      }),true,'窄屏仍能看清所选 Claude 版本');
      await p.click(send);
      await until(()=>f.claude.sessions[0]?.received.length===1,'仅交给目标一次');
      assert.match(f.claude.sessions[0].received[0],/请继续优化/);
      assert.match(f.claude.sessions[0].received[0],/离线/);
      await p.visible(picker+'[data-driver=claude]');
      await p.wait(()=>!document.querySelector('[data-switch-selected]'),'切换成功');
      await replace(p,field,'/plan 规划本地索引');
      await p.click('[data-slash-command=plan]');
      assert.equal(await getValue(p,field),'规划本地索引');
      assert.equal(await getValue(p,mode),'plan');
      await p.click(send);
      await p.visible('[data-plan-execute]:enabled');
      assert.deepEqual(f.claude.sessions[0].planFlags,[false,true]);
      await snapshot(p,'plan',width);
      await controls(p,['[data-plan-execute]',mode,picker]);
      await p.evaluate(()=>location.reload());
      await p.visible('[data-plan-execute]:enabled');
      assert.equal(await getValue(p,mode),'plan');
      await p.click('[data-plan-review]');
      await p.visible('[data-plan-body]');
      assert.match(await p.evaluate(()=>document.querySelector('[data-plan-body]').textContent),/本地索引/);
      await p.click('[data-plan-review]');
      await replace(p,field,'补充一次冷启动测试');
      await p.visible('[data-plan-execute]:disabled');
      await p.click(send);
      await until(()=>f.claude.sessions[0].received.length===3,'修订');
      await p.visible('[data-plan-execute]:enabled');
      assert.deepEqual(f.claude.sessions[0].planFlags,[false,true,true]);
      await p.click('[data-plan-execute]');
      await p.wait(()=>!document.querySelector('[data-plan-card]'),'执行后消费计划');
      await until(()=>f.claude.sessions[0].received.length===4,'执行');
      assert.match(f.claude.sessions[0].received.at(-1),/User-approved plan[\s\S]+冷启动/);
      assert.deepEqual(f.claude.sessions[0].planFlags,[false,true,true,false]);
      assert.equal(await getValue(p,mode),'chat');
      assert.equal(f.app.orchestrator.listThreads().length,1);
      await p.click(picker);
      await p.click('[data-model-id="sonnet"]');
      await p.visible('[data-switch-selected]');
      await replace(p,field,'检查自动选择的实际版本');
      await p.click(send);
      await p.visible('[data-reported-model="claude-sonnet-5-6"]');
      const label='.m-composer [data-model-picker][data-model=sonnet]';
      await p.visible(label);
      assert.match(await p.evaluate(s=>document.querySelector(s).title,label),/上轮实际/);
      await p.click(label);
      await p.wait(()=>{
        const last = document.querySelector('[data-last-turn]');
        if (!last?.innerText.includes('上轮实际使用 · Sonnet 5.6')) return false;
        const r = last.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight && last.scrollWidth <= last.clientWidth &&
          document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === last;
      },'上轮实际版本在自动选项滚动定位后仍然完整可见');
      await snapshot(p,'reported',width);
    } catch(error) {
      if(p) {
        console.log(await p.evaluate(()=>document.body.innerText.slice(-480)).catch(()=>null));
        await snapshot(p,'failure',width).catch(()=>{});
      }
      throw error;
    } finally {await browser.close();}
  });
}

it('375px · 缺少计划能力时不误发，中文委派把参数送入子任务草稿，冲突由用户决定且不创建任务',async t=>{
  const f = await jobHost(t,{staticDir});
  const thread = await f.create();
  const {url} = await f.app.listen(0);
  const profile = join(f.dir,'chrome');
  mkdirSync(profile);
  const browser = chrome(profile);
  try {
    const p = await browser.page(url+'/#/threads/'+thread.id,true,{width:375,height:700});
    await p.visible(mode);
    await replace(p,field,'/');
    await p.visible('[data-slash-command=goal]');
    assert.equal(await p.evaluate(()=>!!document.querySelector(
      '[data-work-mode] option[value=plan], [data-slash-command=plan]')),false);
    await replace(p,field,'/规划 先检查配置');
    await p.visible('.m-work-warning');
    assert.equal(await p.evaluate(s=>!!document.querySelector(s),send),false);
    await p.press('Enter');
    assert.match(await getValue(p,field),/^\/规划 先检查配置/);
    await replace(p,field,'/委派 请先看一下需求');
    await p.visible('[data-slash-command=delegate]');
    await p.click('[data-slash-command=delegate]');
    await p.visible('dialog.m-task-sheet[open] .m-tasks');
    const taskPrompt = '[data-task-prompt]';
    await p.visible(taskPrompt);
    assert.equal(await getValue(p,taskPrompt),'请先看一下需求');
    await snapshot(p,'delegate',375);
    const leave = async () => {
      await p.press('Escape');
      await p.wait(()=>!document.querySelector('dialog[open]'),'关闭委派面板');
    };
    await leave();
    assert.equal(await getValue(p,field),'');
    const more = '/delegate 再核对接口';
    await replace(p,field,more);
    await p.visible('[data-slash-command=delegate]');
    await p.press('Escape');
    await p.visible('.m-work-warning');
    assert.equal(await p.evaluate(s=>!!document.querySelector(s),send),false);
    await p.press('Enter');
    assert.ok((await getValue(p,field)).startsWith(more));
    for (const step of ['keep','append']) {
      await replace(p,field,more);
      await p.click('[data-slash-command=delegate]');
      await p.visible('[data-offer-task]');
      assert.equal(await p.evaluate(()=>!!document.querySelector('[data-task-submit]')),false);
      await p.click('[data-offer-'+step+']');
      await p.visible(taskPrompt);
      assert.equal(await getValue(p,taskPrompt),'请先看一下需求'+(step==='keep'?'':'\n\n再核对接口'));
      await leave();
      assert.equal(await getValue(p,field),step==='keep'?more:'');
    }
    assert.equal(f.app.orchestrator.listThreads().length,1);
    assert.deepEqual(f.events(thread.id).filter(x=>x.type==='user.message'),[]);
    assert.equal(f.claude.sessions.reduce((n,s)=>n+s.received.length,0),0);
    await replace(p,field,'/goal 确认目标不会自动执行');
    await p.visible('[data-slash-command=goal]');
    await p.press('Tab');
    assert.equal(await getValue(p,mode),'goal');
    await replace(p,field,'/chat 仅保留草稿');
    await p.visible('[data-slash-command=chat]');
    await p.press('Enter');
    assert.equal(await getValue(p,mode),'chat');
    assert.equal(await getValue(p,field),'仅保留草稿');
    assert.deepEqual(f.events(thread.id).filter(x=>x.type==='user.message'),[]);
  } finally { await browser.close(); }
});
