/** 有真实 Git 和 Web 传输的检查点恢复验收，所有目录在临时文件夹中。 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { it } from 'node:test';
import { restoreFixture } from '../../apps/server/test/restore-fixture.ts';
import { chrome } from '../../tests/e2e/chrome.mjs';

const dist = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
const row = id => '[data-restore-row="' + id + '"] button';
const consent = '.m-rollback__consent input';
const confirm = 'dialog[open] button[data-restore-confirm]';

for (const mobile of [true, false]) {
  it('FR-WS-06 ' + (mobile ? '375 像素共用目录' : '桌面独立工作树') + ' · 取消、恢复三文件、新会话和恢复备份', async t => {
    assert.ok(existsSync(join(dist, 'index.html')), '请先运行 npm run build:web');
    const f = await restoreFixture(t, { staticDir: dist, worktree: !mobile });
    await f.turn();
    const original = f.files();
    await f.turn();
    const second = f.files();
    const { url } = await f.app.listen(0);
    const browser = chrome(f.root);
    let page;
    try {
      page = await browser.page(url + '/#/threads/' + f.threadId, mobile);
      await page.fill('.m-composer__textarea:enabled', '切换前保留的草稿');
      assert.equal(await page.evaluate(() => document.querySelector('.m-composer__textarea').value), '切换前保留的草稿');
      async function open(id) {
        await page.click('.m-thread__more > summary');
        await page.click('[data-checkpoints]');
        await page.visible(row(id));
        await page.click(row(id));
        await page.visible(confirm);
        await page.wait(() => document.querySelector('.m-rollback__path')?.innerText.length > 2, '展示工作目录');
        const width = await page.evaluate(() => {
          const dialog = document.querySelector('dialog[open]:has(button[data-restore-confirm])');
          return [dialog.scrollWidth, dialog.clientWidth, document.documentElement.scrollWidth, innerWidth];
        });
        assert.ok(width[0] <= width[1] + 1 && width[2] <= width[3] + 1, JSON.stringify(width));
        assert.equal(await page.evaluate(sel => document.querySelector(sel).disabled, confirm), mobile);
        if (mobile) await page.click(consent);
        else assert.equal(await page.evaluate(sel => !!document.querySelector(sel), consent), false);
      }
      await open(1);
      await page.click('dialog[open]:has(button[data-restore-confirm]) button:has(+ button[data-restore-confirm])');
      await page.wait(() => !document.querySelector('dialog[open] button[data-restore-confirm]'), '取消恢复');
      assert.deepEqual(f.files(), second);
      assert.equal(f.forks.length, 0);
      await page.click(row(1));
      await page.visible(confirm);
      if (mobile) {
        assert.equal(await page.evaluate(sel => document.querySelector(sel).disabled, confirm), true);
        await page.click(consent);
      }
      await page.click(confirm);
      await page.wait(() => !!document.querySelector('.m-notice') && [...document.querySelectorAll('.m-notice')].some(el =>
        /检查点 1 另开|session from checkpoint 1/i.test(el.innerText)), '原生会话和工作树恢复', 20000);
      assert.deepEqual(f.files(), original);
      assert.equal(f.spec().resumeSessionId, 'fork-1');
      assert.equal(await page.evaluate(() => document.querySelector('.m-composer__textarea').value), '切换前保留的草稿');
      await open(3);
      await page.click(confirm);
      await page.wait(() => [...document.querySelectorAll('.m-notice')].some(el =>
        /检查点 3 另开|session from checkpoint 3/i.test(el.innerText)), '撤销恢复', 20000);
      assert.deepEqual(f.files(), second);
      assert.equal(f.spec().resumeSessionId, 'fork-2');
      assert.deepEqual(f.forks.map(r => r.providerTurnId), ['native-turn-1', 'native-turn-2']);
      assert.equal(await page.evaluate(() => document.querySelector('.m-composer__textarea').value), '切换前保留的草稿');
      if (mobile) {
        // 工作区切换后写回会话失败。必须保留草稿，明确告知中断，重新选择备份后才允许继续发送。
        const db = f.app.orchestrator.store.db.raw;
        db.exec("CREATE TRIGGER fail_resume BEFORE UPDATE OF resume_session_id ON threads BEGIN SELECT RAISE(ABORT,'test'); END");
        await open(1);
        await page.click(confirm);
        await page.wait(() => !!document.querySelector('[data-restore-interrupted]') &&
          document.querySelector('.m-composer__row button')?.disabled && !document.querySelector('dialog[open] button[data-restore-confirm]'),
          '恢复中断，暂停发送', 20000);
        db.exec('DROP TRIGGER fail_resume');
        assert.deepEqual(f.files(), original);
        assert.equal(f.spec().resumeSessionId, 'fork-2');
        await page.visible(row(5));
        await page.click(row(5));
        await page.visible(confirm);
        await page.click(consent);
        await page.click(confirm);
        await page.wait(() => !document.querySelector('[data-restore-interrupted]') &&
          document.querySelector('.m-composer__row button')?.disabled === false, '重新选择备份后可发送', 20000);
        assert.deepEqual(f.files(), second);
        assert.equal(f.spec().resumeSessionId, 'fork-4');
        assert.equal(await page.evaluate(() => document.querySelector('.m-composer__textarea').value), '切换前保留的草稿');
      }
    } catch (error) {
      if (page) t.diagnostic(await page.evaluate(() => document.body.innerText.slice(-560)).catch(() => '页面未就绪'));
      throw error;
    } finally { await browser.close(); }
  });
}
