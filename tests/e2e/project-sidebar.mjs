// 在临时项目中实按桌面与手机项目目录，核对本机顺序、工作树分支和对话归属。
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createApp } from '../../apps/server/src/app.ts';
import { dispatch } from '../../apps/server/src/rpc.ts';
import { makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { local } from '../../apps/server/test/provider-fixture.ts';
import { temporary } from '../../evals/perf/host.mjs';
import { chrome, until } from './chrome.mjs';
import { choose } from './thread-project.mjs';

const { values } = parseArgs({ options: { dist: { type: 'string' }, screenshots: { type: 'string' } } });
process.env.GIT_ALLOW_PROTOCOL = 'file';
const settings = '.m-sidebar-prefs';
const rail = '.m-rail__section[data-project]';
const group = '.m-rail-group';
const branch = '[data-setting=sidebarBranch] [role=switch]';
const compact = '[data-setting=sidebarLimit] select';
const config = '.m-sidebar-project';
const alpha = 'Alpha';
const bridge = 'Bridge';
const long = 'Zoom-' + '多语言-long-'.repeat(5) + 'project';

async function capture(page, tag) {
  const wide = await page.evaluate(() => Array.from(document.querySelectorAll(
    'html,.m-page,.m-app__nav,.m-rail,.m-rail-group,.m-sidebar-prefs,.m-sidebar-project,.m-project-drawer[open],.m-project-drawer[open] .m-sheet__body'))
    .filter(el => el.getClientRects().length && el.scrollWidth > el.clientWidth + 1)
    .map(el => [el.className, el.scrollWidth, el.clientWidth]));
  assert.deepEqual(wide, [], tag);
  if (values.screenshots) {
    mkdirSync(values.screenshots, { recursive: true });
    writeFileSync(join(values.screenshots, tag + '.png'), await page.screenshot());
  }
}

async function order(page, expected, selector = '.m-rail-group > button:first-child > span') {
  await until(() => page.evaluate((s, names) => {
    const labels = Array.from(document.querySelectorAll(s), el => el.textContent);
    return JSON.stringify(labels) === JSON.stringify(names);
  }, selector, expected), '项目排序 ' + expected.join(' → '));
}

async function desktop(page, branchName, repo) {
  await page.visible(group);
  await page.click('.m-app__filter summary');
  await page.click('.m-app__filter .m-rail-settings');
  await page.visible(settings + ' h2[data-section=sidebar]');
  await page.wait(() => location.hash.includes('panel=sidebar'), '定位侧栏设置');
  for (const [term, key] of [['侧栏视图', 'sidebarView'], ['项目排序', 'sidebarOrder'], ['工作树', 'sidebarBranch'],
    ['收起后显示统计', 'sidebarSummary'], ['显示数量', 'sidebarLimit'], ['置顶项目', 'sidebarPins']]) {
    await page.fill('[data-find-settings]', term);
    await page.click('[data-go-setting$="setting=' + key + '"]');
    await until(() => page.evaluate(id => document.activeElement?.closest('[data-setting]')?.dataset.setting === id, key),
      '搜索定位到 ' + key);
  }
  await choose(page, '[data-setting=sidebarOrder] select', 'name');
  await order(page, [alpha, bridge, long]);
  await choose(page, compact, '3');
  await page.click(branch);
  await page.visible('.m-rail-branch');
  assert.equal(await page.evaluate(() => document.querySelector('.m-rail-branch').textContent), branchName);
  assert.equal(await page.evaluate(() => document.querySelector('.m-rail__section').querySelectorAll('.m-rail-entry').length), 3);
  await page.click(rail + ' .m-rail__heading');
  await page.wait(() => document.querySelector('.m-rail__section').querySelectorAll('.m-rail-entry').length === 5, '查看更多');
  await page.click(group + ' > button:first-child');
  await page.visible('.m-rail-summary');
  const summary = await page.evaluate(() => document.querySelector('.m-rail-summary').textContent);
  assert.match(summary, /待处理 1/);
  assert.match(summary, /进行中 1/);
  await page.click('[data-setting=sidebarSummary] [role=switch]');
  await page.wait(() => !document.querySelector('.m-rail-summary'), '关闭收起摘要');
  await page.click('[data-setting=sidebarSummary] [role=switch]');
  await page.click(config + ' [data-move="1"]:enabled');
  await order(page, [bridge, alpha, long]);
  await page.wait(() => document.querySelector('[data-setting=sidebarOrder] select').value === 'manual', '切到手动顺序');
  await page.click(rail + ':nth-of-type(2) .m-rail-pin');
  await order(page, [alpha, bridge, long]);
  await page.visible(config + ' [aria-pressed=true]');
  assert.equal(await page.evaluate(() => document.querySelector('.m-sidebar-project [data-move="1"]').disabled), true);
  await capture(page, '1280-projects');
  await choose(page, '[data-setting=sidebarView] select', 'active');
  await page.wait(() => document.querySelectorAll('.m-rail-item').length === 2 && !document.querySelector('.m-rail-group'), '活跃对话');
  await page.click('.m-app__filter summary');
  await page.click('.m-app__filter button:nth-of-type(2)');
  await order(page, [alpha, bridge, long]);
  await page.visible('.m-rail-summary');
  const key = await page.evaluate(() => Object.keys(localStorage).find(k => k.startsWith('marina.sidebar.v2.')));
  assert.ok(key);
  const text = await page.evaluate(k => localStorage.getItem(k), key);
  for (const value of [repo, 'Alpha', 'Bridge', 'Zoom-', branchName]) assert.equal(text.includes(value), false);
  console.log(JSON.stringify({ width: 1280, summary, count: 5, order: JSON.parse(text).order, privatePaths: true }));
}

async function mobile(page, width, en) {
  await page.visible('.m-threads__projects');
  await page.click('.m-threads__projects');
  await order(page, [alpha, bridge, long]);
  await page.visible('.m-rail-summary');
  const targets = await page.evaluate(() => Array.from(document.querySelectorAll('.m-rail-group .m-icon-button'),
    el => [el.clientWidth, el.clientHeight]));
  assert.ok(targets.length === 6 && targets.every(([w, h]) => w >= 44 && h >= 44), JSON.stringify(targets));
  await capture(page, width + '-collapsed');
  await page.click(group + ' > button:first-child');
  await page.visible('.m-rail-branch');
  await page.click('.m-rail-pin[aria-pressed=true]');
  await order(page, [bridge, alpha, long]);
  await capture(page, width + '-branch');
  await page.click(rail + ':nth-of-type(2) .m-rail-pin');
  await order(page, [alpha, bridge, long]);
  await page.click(group + ' > button:first-child');
  await page.back();
  await page.wait(() => !document.querySelector('.m-project-drawer[open]'), '退出目录');
  await page.evaluate(usePanel => {
    if (!usePanel) {
      // 标题已经出现、分区的下一帧定位尚未执行时，用户已开始搜索。
      const observer = new MutationObserver(() => {
        const search = document.querySelector('[data-find-settings]');
        if (!search || !document.querySelector('[data-section=sidebar]')) return;
        observer.disconnect();
        search.focus();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
    location.hash = usePanel ? '#/settings?panel=sidebar' : '#/settings?section=sidebar';
  }, en);
  await page.visible(settings + ' h2');
  await page.visible(config);
  await order(page, [alpha, bridge, long], config + ' strong');
  if (!en) {
    await page.wait(() => location.hash === '#/settings?panel=sidebar', '仅消费一次分区定位');
    assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-find-settings]')), true,
      '异步加载完成不能抢走设置搜索框的焦点');
  }
  await page.fill('[data-find-settings]', en ? 'Project order' : '项目排序');
  await page.click('[data-go-setting$="setting=sidebarOrder"]');
  await page.wait(() => document.activeElement?.closest('[data-setting]')?.dataset.setting === 'sidebarOrder', '手机查找项目排序');
  await capture(page, width + '-settings');
  await page.click(config + ' [aria-pressed=true]');
  await order(page, [bridge, alpha, long], config + ' strong');
  await page.click(config + ':nth-of-type(2) [aria-pressed=false]');
  await order(page, [alpha, bridge, long], config + ' strong');
  await capture(page, width + '-sort');
  console.log(JSON.stringify({ width, en, targets, back: true, manual: true }));
}

await temporary(async dir => {
  const profile = join(dir, 'browser');
  mkdirSync(profile);
  const driver = new FakeAdapter();
  const app = createApp({ dataDir: join(dir, 'host'), idleReclaim: false, knownBinaries: [],
    staticDir: resolve(values.dist ?? 'apps/web/dist'), adapters: new Map([['fake', driver]]) });
  const call = (method, params = {}) => dispatch(app.ctx, local, method, params);
  let browser;
  try {
    const { url } = await app.listen(0);
    const repo = realpathSync(makeRepo(dir, alpha));
    const create = async (title, projectRoot, worktree = 'root') => (await call('thread.create', {
      driverId: 'fake', projectRoot, title, command: [process.execPath], worktree,
    })).thread;
    await create('较早对话', repo);
    await create('另一条对话', repo);
    const task = await create('等我审批', repo);
    const working = await create('正在执行', repo);
    await call('thread.send', { threadId: task.id, text: 'ask-permission', clientMessageId: 'permission' });
    await call('thread.send', { threadId: working.id, text: 'hang', clientMessageId: 'working' });
    const child = await create('独立工作树', repo, 'new');
    await create('Bridge / 1', realpathSync(makeRepo(dir, bridge)));
    await create('支持很长的项目名称', realpathSync(makeRepo(dir, long)));
    const branchName = (await call('thread.get', { threadId: child.id })).thread.branch;
    assert.ok(branchName);
    const before = await call('settings.get');
    browser = chrome(profile);
    const pc = await browser.page(url + '/#/threads', false, { width: 1280, height: 840 });
    await desktop(pc, branchName, repo);
    for (const width of [320, 375]) {
      const en = width === 375;
      if (en) await pc.evaluate(() => localStorage.setItem('marina.device.v1', JSON.stringify({ locale: 'en' })));
      const phone = await browser.page(url + '/#/threads', true, { width, height: 640 });
      await mobile(phone, width, en);
    }
    await pc.activate();
    await order(pc, [alpha, bridge, long]);
    await pc.click('.m-sidebar-reset');
    await pc.wait(() => !document.querySelector('.m-rail-branch,.m-rail-summary,.m-rail-pin[aria-pressed=true]') &&
      document.querySelector('[data-setting=sidebarLimit] select').value === '30', '恢复侧栏默认值');
    assert.deepEqual(await call('settings.get'), before);
    assert.equal(driver.sessions.length, 2, '没有新发送');
  } finally {
    try { await browser?.close(); } finally { await app.close(); }
  }
});
