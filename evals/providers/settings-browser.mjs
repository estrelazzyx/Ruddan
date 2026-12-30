// Settings are pages. Selecting a category hides other forms while preserving local drafts.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../../apps/server/src/app.ts';
import { chrome } from '../../tests/e2e/chrome.mjs';

const staticDir = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
const images = process.env.MARINA_SETTINGS_IMAGES;

it('设置 · 远程访问、账号、智能体程序单独呈现，切换后保留输入和历史位置', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ruddan-categories-'));
  const app = createApp({ dataDir: join(root,'host'), staticDir, idleReclaim:false,
    knownBinaries: ['codex','claude','opencode','gemini'] });
  // 不触发本机的真实程序。只有手动执行检查才会读取一次版本报表。
  let checks=0;
  t.mock.method(app.ctx,'discover', async () => {
    checks++;
    return {servicePath:'/bin',shellPath:null,checkedAt:Date.now(),findings:[
      {binary:'codex',status:'notInstalled'},
      {binary:'claude',status:'found',version:'2.1.test',path:'/example/claude',loginState:'unknown'},
      {binary:'gemini',status:'notOnServicePath',version:null,path:'/example/gemini'},
    ]};
  });
  const profile = join(root,'browser');
  mkdirSync(profile);
  const browser = chrome(profile);
  t.after(async () => {
    try { await browser.close(); } finally {
      await app.close();
      await rm(root, { recursive:true, force:true, maxRetries:5 });
    }
  });
  const { url } = await app.listen(0);
  const initial = app.settings.get();
  for (const width of [1280,320,375]) {
    const page = await browser.page(url + '/#/settings?panel=network', width < 900,
      { width, height:width === 320 ? 568 : 812 });
    const panel = async key => {
      await page.visible('#panel-' + key + ':not([hidden]) h2');
      await page.evaluate(() => document.fonts.ready.then(() => true));
      const observed = await page.evaluate(key => {
        const panels = [...document.querySelectorAll('.m-indexed__panel')];
        const visible = () => panels.filter(p => [...p.children].some(el => el.getClientRects().length));
        const top = visible().map(el => el.id);
        window.scrollTo(0, document.body.scrollHeight);
        const end = visible().map(el => el.id);
        window.scrollTo(0,0);
        return { top, end, active:document.querySelector('[data-dest][aria-current]')?.dataset.dest,
          overflow:document.documentElement.scrollWidth > innerWidth,
          hiddenControls:panels.filter(p => p.hidden).some(p => [...p.querySelectorAll('input,button,select,a')]
            .some(el => el.getClientRects().length > 0)) };
      }, key);
      assert.deepEqual(observed,{top:['panel-'+key],end:['panel-'+key],active:key,overflow:false,hiddenControls:false});
      if (images) writeFileSync(join(images, key + '-' + width + '.png'),await page.screenshot());
    };
    const pick = async key => {
      await page.click('[data-dest=' + key + ']');
      await panel(key);
    };
    await panel('network');
    await pick('instances');
    await page.click('.m-profiles__head button.m-btn--primary');
    await page.fill('.m-profiles input[maxlength="72"]', '设计组');
    await pick('providers');
    const before = checks;
    await page.visible('[data-check-programs]:enabled');
    assert.equal(await page.evaluate(()=>document.querySelectorAll('[data-program]').length),3);
    await page.click('.m-agent-list__more');
    await page.visible('[data-program=gemini]');
    await page.click('.m-agent-list__more');
    assert.equal(checks,before);
    await page.click('[data-check-programs]');
    await page.visible('[data-program=claude] [data-program-status=found]');
    assert.equal(checks,before+1);
    await page.visible('[data-program=codex] [data-program-status=absent]');
    await page.click('[data-program=claude]');
    await page.visible('[data-program=claude] + .m-agent-list__edit code');
    assert.equal(await page.evaluate(()=>document.querySelector('.m-agent-list__detail code').textContent),'/example/claude');
    assert.match(await page.evaluate(()=>document.querySelector('.m-agent-list__detail').innerText),/2\.1\.test/);
    if (images) writeFileSync(join(images,'program-check-'+width+'.png'),await page.screenshot());
    await page.fill('.m-provider-path input', '/usr/local/bin/alternate-claude');
    await page.visible('.m-agent-list__edit .m-btn--primary:enabled');
    assert.equal(await page.evaluate(() => document.querySelector('[data-program=codex]').disabled),true);
    await pick('network');
    await page.evaluate(() => history.back());
    await panel('providers');
    assert.equal(await page.evaluate(() => document.querySelector('.m-provider-path input').value), '/usr/local/bin/alternate-claude');
    await page.evaluate(() => history.forward());
    await panel('network');
    await pick('instances');
    assert.equal(await page.evaluate(() => document.querySelector('.m-profiles input[maxlength="72"]').value), '设计组');
    await pick('network');
    await page.evaluate(() => location.reload());
    await page.wait(() => document.readyState === 'complete' && !!document.querySelector('#panel-network:not([hidden]) h2'), '恢复选中的分区');
    await panel('network');
    console.log(JSON.stringify({width,singlePanel:true,reload:true,backAndForward:true}));
  }
  assert.deepEqual(app.settings.get(),initial);
});
