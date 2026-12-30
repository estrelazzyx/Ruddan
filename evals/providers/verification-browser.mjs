/**
 * DP-8、FR-REV-05、FR-REV-13。只在临时 Git 仓库执行测试本身声明的 Node 命令。
 * 两个窗口从收件箱、变更包、列表与线程核对同一份验证证据。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { it } from 'node:test';
import { createApp } from '../../apps/server/src/app.ts';
import { dispatch } from '../../apps/server/src/rpc.ts';
import { makeRepo, scratch, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { local } from '../../apps/server/test/provider-fixture.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';

const staticDir = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
async function screen(page, label) {
  const overflow = await page.evaluate(() => {
    const blocks = ['html', '.m-thread', '.m-thread__head', '.m-inbox', '.m-threads__row', '.m-verify',
      '.m-settings', '.m-diag', 'dialog[open]'];
    return [...document.querySelectorAll(blocks.join(','))].filter(el => el.scrollWidth - el.clientWidth > 1)
      .map(el => [el.className, el.clientWidth, el.scrollWidth]);
  });
  assert.deepEqual(overflow, [], label);
  if (process.env.MARINA_MODEL_IMAGES) await writeFile(join(process.env.MARINA_MODEL_IMAGES, label + '.png'), await page.screenshot());
}

it('DP-8 主机、收件箱和对话从跳过到通过，不复用已经过期的结果', async t => {
  const { dir, cleanup } = scratch('review-ui');
  const repo = makeRepo(dir, 'Ruddan');
  const profile = join(dir, 'browser');
  const marker = join(dir, 'ran');
  const release = join(dir, 'release');
  const command = [process.execPath, 'verify.cjs'];
  mkdirSync(profile);
  write(join(repo, 'marina.json'), JSON.stringify({ verify: command }));
  write(join(repo, 'verify.cjs'), [
    'const fs = require("node:fs");',
    'fs.writeFileSync("../ran", "ok");',
    'const id = setInterval(() => { if (fs.existsSync("../release")) clearInterval(id); }, 20);',
  ].join('\n'));
  const app = createApp({ dataDir: join(dir, 'host'), staticDir, knownBinaries: [], idleReclaim: false,
    adapters: new Map([['fake', new FakeAdapter()]]) });
  const browser = chrome(profile);
  t.after(async () => {
    try { await browser.close(); }
    finally { try { await app.close(); } finally { cleanup(); } }
  });
  const call = (method, params) => dispatch(app.ctx, local, method, params);
  const { url } = await app.listen(0);
  const { thread } = await call('thread.create', { projectRoot: repo, title: '优化模型选择与线程布局',
    command: [process.execPath], driverId: 'fake' });
  const threadId = thread.id;
  await call('thread.send', { threadId, text: '核对项目变更', clientMessageId: 'review' });
  await until(() => app.orchestrator.getThread(threadId).statusReason === 'verify:skipped', '尚未批准');
  assert.equal(existsSync(marker), false);
  const home = url + '/#/inbox';
  const desktop = await browser.page(home, false, { width: 1344, height: 846 });
  const phone = await browser.page(home, true, { width: 320, height: 606 });
  const status = (page, value) => page.visible('.m-inbox__summary[data-verification="' + value + '"]');
  const review = '.m-inbox__actions a[href^="#/review/"]';
  const change = '.m-verify .m-badge';
  const has = async (page, selector, pattern) => until(async () => pattern.test(await page.evaluate(
    s => document.querySelector(s)?.innerText ?? '', selector)), selector + ' ' + pattern);
  await status(desktop, 'skipped');
  await status(phone, 'skipped');
  await screen(phone, 'skipped-320');
  await phone.click('.m-inbox__thread');
  await has(phone, '.m-thread__status-row', /已跳过|Skipped/);
  await screen(phone, 'thread-skipped-320');
  const bar = await phone.evaluate(() => {
    const badge = document.querySelector('.m-thread__status-row .m-status').getBoundingClientRect();
    const buttons = [...document.querySelectorAll('.m-thread__actions > .m-icon-button, .m-thread__mobile-meta')];
    const first = buttons[0].getBoundingClientRect();
    return {
      sameRow: badge.right <= first.left && Math.abs(badge.top + badge.height / 2 - first.top - first.height / 2) < 2,
      interactive: buttons.every(el => {
        const r = el.getBoundingClientRect();
        return r.width >= 32 && r.height >= 32 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }),
    };
  });
  assert.deepEqual(bar, { sameRow: true, interactive: true }, '窄屏验证状态与操作同排，点击区独立');
  await phone.click('.m-app__link[href="#/inbox"]');
  await status(phone, 'skipped');

  await desktop.click(review);
  await has(desktop, change, /已跳过|Skipped/);
  await desktop.click('.m-verify .m-btn--primary:enabled');
  await desktop.visible('dialog[open] .m-verify__prompt');
  await has(desktop, '.m-verify__prompt', /verify\.cjs/);
  assert.equal(existsSync(marker), false, '仅展开命令不能运行');
  await desktop.click('dialog[open]:has(.m-verify__prompt) .m-btn--primary:enabled');
  await until(() => existsSync(marker), '批准后执行');
  await status(phone, 'running');
  await has(desktop, change, /正在验证|Checking/);
  write(release, 'done');
  await status(phone, 'passed');
  await has(desktop, change, /验证通过|Passed/);
  await phone.click('.m-app__link[href="#/threads"]');
  await has(phone, '.m-threads__row-side', /验证通过|Verified/);
  await screen(phone, 'verified-320');

  write(join(repo, 'later.js'), 'console.log("updated")\n');
  await desktop.evaluate(() => location.reload());
  await has(desktop, change, /已过期|Expired/);
  await has(phone, '.m-threads__row-side', /已过期|Out of date/);
  await phone.click('.m-app__link[href="#/inbox"]');
  await status(phone, 'expired');
  await screen(phone, 'expired-320');
  await screen(desktop, 'expired-1344');
  const inbox = await call('inbox.list', {});
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].verification, 'expired');
  assert.equal((await call('change.get', { threadId, source: 'uncommitted' })).pkg.merge.recommended, false);

  // 目录只跳转到当前可见的标题，不触发检查、导出或保存操作。
  for (const [page, width] of [[phone, 320], [desktop, 1344]]) {
    for (const path of ['settings', 'diagnostics']) {
      await page.evaluate(path => { location.hash = '#/' + path; }, path);
      await page.visible('.m-indexed .m-section-nav > button:nth-of-type(3)');
      await screen(page, path + '-' + width);
      await page.click('.m-section-nav > button:last-of-type');
      await page.wait(() => document.activeElement?.tagName === 'H2', '焦点移至分组');
      assert.equal(await page.evaluate(() => {
        const heading = document.activeElement;
        const box = heading.getBoundingClientRect();
        const nav = document.querySelector('.m-section-nav').getBoundingClientRect();
        const clear = box.top >= nav.bottom - 1 || box.left >= nav.right - 1;
        const hit = document.elementFromPoint(box.x + 5, box.top + box.height / 2);
        return clear && heading.contains(hit) && box.top >= 0 && box.bottom < innerHeight
          && heading.textContent.trim() === document.querySelector('.m-section-nav > button:last-of-type').textContent;
      }), true, '标题没有被导航遮挡');
      await page.click('.m-section-nav > button:first-of-type');
      await page.wait(() => document.querySelector('.m-section-nav > button:first-of-type')?.hasAttribute('aria-current'), '回到首个分组');
    }
  }
});
