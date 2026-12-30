/** 通过主导航、页内目录和搜索打开次级页面。只使用临时项目和模拟智能体。 */
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { it } from 'node:test';
import { createApp } from '../../apps/server/src/app.ts';
import { dispatch } from '../../apps/server/src/rpc.ts';
import { makeRepo, scratch, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { local } from '../../apps/server/test/provider-fixture.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';

const staticDir = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
const main = path => '.m-app__link[href="#/' + path + '"]';
const to = path => '.m-app__main a[href="#/' + path + '"]';
const selected = page => page.evaluate(() => document.querySelector('.m-section-nav [aria-current]')?.dataset.dest);

async function heading(page, label) {
  await until(() => page.evaluate(text => {
    const el = document.querySelector('.m-app__main h1');
    if (!el?.textContent.includes(text)) return false;
    const r = el.getBoundingClientRect();
    return getComputedStyle(el).clipPath === 'none' && r.height >= 16 && r.width >= 2 * 16 &&
      el.contains(document.elementFromPoint(r.x + 4, r.y + r.height / 2));
  }, label), '可见标题 ' + label);
  const overflow = await page.evaluate(() => {
    const selectors = 'html, .m-page, .m-app__main, .m-page-head, .m-indexed__body, .m-section-nav, .m-app__link, dialog[open]';
    return [...document.querySelectorAll(selectors)].filter(el => el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.className, el.scrollWidth, el.clientWidth]);
  });
  assert.deepEqual(overflow, [], label);
}

async function tool(page, path) {
  await page.click('.m-tools-trigger');
  await page.visible('dialog.m-tools[open]');
  await page.click('.m-tools a[href="#/' + path + '"]');
  await page.wait(() => !document.querySelector('.m-tools[open]'), '选择工具后关闭菜单');
}

async function command(page, needle, id) {
  await page.click('.m-app__palette');
  await page.fill('.m-palette [role=combobox]', needle);
  await page.click('.m-palette [data-command="' + id + '"]');
}

async function jump(page, key) {
  await page.click('.m-section-nav [data-dest="' + key + '"]');
  await until(async () => await selected(page) === key && await page.evaluate(expected => {
    const el = document.activeElement;
    const box = el.getBoundingClientRect();
    return el.dataset.section === expected && el.contains(document.elementFromPoint(box.x + 5, box.y + box.height / 2));
  }, key), '命中所选分区 ' + key);
}

it('次级页面有明确的入口和返回路径，定位、查看和取消不会提交修改', async t => {
  const { dir } = scratch('page-walk');
  const repo = realpathSync(makeRepo(dir, 'Ruddan'));
  write(join(repo, 'navigation.ts'), 'export const route = "Review diff";\n');
  const profile = join(dir, 'browser');
  mkdirSync(profile);
  const driver = new FakeAdapter();
  driver.id = 'codex';
  driver.capabilities = { ...driver.capabilities, supportsModelSelection: true, supportsTurnModel: true };
  const app = createApp({ dataDir: join(dir, 'host'), staticDir, knownBinaries: ['codex'],
    idleReclaim: false, adapters: new Map([['codex', driver]]) });
  const browser = chrome(profile);
  t.after(async () => {
    try { await browser.close(); }
    finally {
      try { await app.close(); }
      finally { await rm(dir, { recursive: true, force: true, maxRetries: 6 }); }
    }
  });
  const call = (method, params = {}) => dispatch(app.ctx, local, method, params);
  const { url } = await app.listen(0);
  const create = async title => (await call('thread.create', {
    title, projectRoot: repo, command: [process.execPath], driverId: 'codex',
  })).thread.id;
  const threadId = await create('导航回归 NavSample42');
  await create('未开始的任务');
  app.orchestrator.commit(threadId, [], { state: 'idle', reason: 'turn:completed' });
  const before = await call('settings.get');

  for (const width of [1280, 320, 375]) {
    await t.test(String(width) + 'px', async () => {
      const mobile = width <= 760;
      const page = await browser.page(url + '/#/threads', mobile, { width, height: mobile ? 652 : 810 });
      await heading(page, '全部对话');
      await page.visible('.m-threads__row');
      assert.equal(await page.evaluate(() => {
        const links = [...document.querySelectorAll('nav .m-app__link')];
        return links.length === 5 && links.every(a => {
          const r = a.getBoundingClientRect();
          if (!a.querySelector('span') && !a.matches('[href="#/notifications"][aria-label]')) return false;
          return r.width >= 28 && r.height >= 32 && r.y >= 0 && r.bottom <= innerHeight && a.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        });
      }), true, '底栏四个带文字的入口和通知都在首屏，中心点可点击');
      await page.click('.m-tools-trigger');
      await page.visible('dialog.m-tools[open]');
      await page.press('Escape');
      await page.wait(() => !document.querySelector('.m-tools[open]') && document.activeElement?.matches('.m-tools-trigger'),
        '退出工具后焦点回到入口');
      if (mobile) {
        await page.fill('.m-threads__search input', 'NavSample42');
        await page.click('.m-threads__projects');
        await page.visible('.m-project-drawer[open] .m-rail-group');
        await page.press('Escape');
        await page.wait(() => location.hash === '#/threads' && !document.querySelector('dialog[open]') &&
          document.activeElement.matches('.m-threads__projects'), '关闭项目目录时焦点回到按钮');
        await page.click('.m-threads__projects');
        await page.visible('.m-project-drawer[open]');
        await page.evaluate(() => history.back());
        await page.wait(() => !document.querySelector('dialog[open]') &&
          document.querySelector('.m-threads__search input')?.value === 'NavSample42', '系统后退保留对话搜索');
        // 浏览器可以发出无法取消的 cancel，随后自行关闭。把后退保留到这对事件
        // 都送达后再执行，稳定覆盖历史位置尚未切换的情况。
        await page.click('.m-threads__projects');
        await page.visible('.m-project-drawer[open]');
        const requests = await page.evaluate(async () => {
          const panel = document.querySelector('.m-project-drawer[open]');
          const back = history.back;
          let count = 0;
          history.back = () => { count++; };
          try {
            const closed = new Promise(resolve => panel.addEventListener('close', resolve, { once: true }));
            panel.dispatchEvent(new Event('cancel', { cancelable: false }));
            panel.close();
            await closed;
          } finally {
            delete history.back;
          }
          if (count === 1) back.call(history);
          return count;
        });
        assert.equal(requests, 1, '同一次原生取消与关闭只请求一次后退');
        await page.wait(() => location.hash === '#/threads' &&
          document.activeElement.matches('.m-threads__projects') &&
          document.querySelector('.m-threads__search input')?.value === 'NavSample42', '关闭后仍在保留筛选的原列表');
        await page.click('.m-threads__search input');
        await page.press('Escape');
        await page.wait(() => document.querySelectorAll('.m-threads__row').length === 2, '清空对话搜索');
        await page.click('.m-threads__projects');
      }
      {
        await page.visible('.m-rail-group');
        await page.click('.m-rail-group button');
        await page.wait(() => !document.querySelector('.m-rail-entry'), '折叠项目');
        await page.click('.m-rail-group button');
        await page.wait(() => document.querySelectorAll('.m-rail-entry').length === 2, '展开同一个项目的两个对话');
        await page.click('.m-rail-group a');
        await until(() => page.evaluate(path => document.querySelector('.m-create__project select')?.value === path, repo),
          '项目内新建默认选中本项目');
        await page.press('Escape');
        if (mobile) {
          await page.wait(() => document.querySelector('.m-project-drawer[open]') &&
            !document.querySelector('.m-new-thread[open]'), '取消新建，仍在刚打开的项目目录');
          await page.press('Escape');
        }
        await page.wait(() => location.hash === '#/threads' && !document.querySelector('dialog[open]') &&
          !!document.querySelector('.m-tools-trigger')?.getClientRects().length, '未提交，返回对话目录');
      }
      if (!mobile) {
        await page.click('.m-app__groups a[href*="folder=1"]');
        await page.visible('dialog[open] [data-browse-folder]');
        await page.fill('dialog[open] .m-create__body textarea', '不发送的草稿');
        await page.click('dialog[open] [data-browse-folder]');
        await page.visible('.m-folder-picker[open] [data-pick-folder]:enabled');
        await page.press('Escape');
        await page.wait(() => !document.querySelector('.m-folder-picker[open]') &&
          document.querySelector('dialog[open] .m-create__body textarea')?.value === '不发送的草稿',
          '退出文件夹选择时新建对话与草稿保留');
        await page.press('Escape');
        await page.wait(() => !document.querySelector('dialog[open]'), '退出新建对话');
      }
      await tool(page, 'review');
      await heading(page, '代码审查');
      await page.visible('[data-queue=pending] .m-review__item');
      await page.visible('[data-queue=other] .m-review__item');
      await page.fill('.m-queue input[type=search]', 'NavSample42');
      await page.wait(() => document.querySelectorAll('.m-review__item').length === 1, '筛选线程');
      await page.click('.m-review__item');
      await heading(page, '审查变更');
      await page.wait(() => document.querySelector('.m-review__diff')?.textContent.includes('Review diff'), '项目文件差异');
      await page.click('.m-review__tabs button:nth-child(2)');
      await page.wait(() => document.querySelector('.m-review__tabs button:nth-child(2)')?.getAttribute('aria-pressed') === 'true', '切换差异范围');
      await page.click('.m-changes__return a[href="#/review"]');
      await page.visible('.m-review__item');
      assert.equal(await page.evaluate(() => document.querySelector('.m-queue input').value), 'NavSample42');
      await page.fill('.m-queue input', '-absent');
      await page.click('.m-queue .m-empty button');
      await page.visible('[data-queue=other] .m-review__item');

      await tool(page, 'worktrees');
      await heading(page, '工作树');
      await page.click('.m-wt .m-empty a');
      await page.visible('dialog[open] .m-create__project select[aria-describedby]');
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.m-create__project select')].map(el => el.value)), ['add', 'new']);
      await page.press('Escape');
      await heading(page, '工作树');
      await page.click(to('settings?section=cleanup'));
      await page.wait(() => document.activeElement?.matches('.m-settings select') && location.hash === '#/settings?panel=environment', '定位清理策略');
      await until(async () => await selected(page) === 'environment', '清理策略所在分区');
      if (mobile) await page.click('.m-indexed__back');
      for (const key of ['network', 'environment', 'instances', 'providers', 'privacy']) {
        await jump(page, key);
        const visible = await page.evaluate(() => {
          window.scrollTo(0, document.body.scrollHeight);
          return [...document.querySelectorAll('.m-settings h2[data-section]')]
            .filter(el => el.getClientRects().length > 0).map(el => el.dataset.section);
        });
        assert.deepEqual(visible, [key], '滚到底部只能看到当前分类');
        if (key !== 'privacy' && mobile && await page.evaluate(() => !!document.querySelector('.m-indexed__back'))) await page.click('.m-indexed__back');
      }
      if (mobile) await page.click('.m-indexed__back');
      await jump(page, 'device');
      await page.click(to('settings/pairing'));
      await heading(page, '设备配对与共享');
      await jump(page, 'devices');
      // 空设备列表很短，目录仍在首屏时无需浮动的返回按钮。
      if (mobile && await page.evaluate(() => !!document.querySelector('.m-indexed__back'))) await page.click('.m-indexed__back');
      await page.visible('.m-pair [data-dest=pairing]');
      await page.click('.m-pair .m-jump-back');
      await heading(page, '设置');
      await command(page, '免打扰', 'settings:quiet');
      await page.wait(() => document.activeElement?.hasAttribute('data-device-quiet'), '定位免打扰');
      await page.click(main('notifications'));
      await heading(page, '通知记录');
      await page.click(to('settings/notifications'));
      await heading(page, '通知设置');
      await page.visible('[data-section=notices]');
      assert.equal(await page.evaluate(() => document.querySelector('.m-notice-log') === null), true);
      await page.click(to('notifications'));
      await heading(page, '通知记录');
      await tool(page, 'diagnostics');
      await heading(page, '用量与诊断');
      await jump(page, 'agents');
      if (!mobile) {
        await page.click(main('threads'));
        await page.click('.m-threads__row[href="#/threads/' + threadId + '"]');
        await page.visible('[data-model-picker]:enabled');
        await command(page, '切换模型', 'model');
        await page.visible('[data-model-menu][open] input[type=search]');
        await page.press('Escape');
        await page.wait(() => !document.querySelector('dialog[open]'), '取消切换');
      }
    });
  }
  await t.test('640px 英文侧栏的整段标签都在点击区内', async () => {
    const page = await browser.page(url + '/#/threads', true, { width: 640, height: 730 });
    await page.visible('.m-app__dock');
    await page.evaluate(() => {
      localStorage.setItem('marina.device.v1', JSON.stringify({ locale: 'en' }));
      location.reload();
    });
    await page.wait(() => document.documentElement.lang === 'en'
      && document.querySelector('.m-app__dock a[href="#/settings"]')?.textContent.includes('Settings'), '英文导航');
    for (const route of ['threads', 'settings']) {
      if (route === 'settings') await page.click(main(route));
      await page.visible('.m-app__dock a[aria-current][href="#/' + route + '"]');
      const result = await page.evaluate(async () => {
        await document.fonts.ready;
        const rail = document.querySelector('.m-app__dock');
        return [...rail.querySelectorAll('.m-app__link')].filter(link => {
          const r = link.getBoundingClientRect();
          const label = link.querySelector('span')?.getBoundingClientRect();
          return !label || r.width < 32 || label.left < r.left - 0.5 || label.right > r.right + 0.5 ||
            r.right > rail.getBoundingClientRect().right + 0.5 ||
            !link.contains(document.elementFromPoint(label.right - 1, label.top + label.height / 2));
        }).map(link => link.innerText);
      });
      assert.deepEqual(result, [], '不能让末尾的字落在点击区外');
    }
  });
  assert.equal((await call('thread.list')).threads.length, 2);
  assert.deepEqual((await call('settings.get')).settings, before.settings);
});
