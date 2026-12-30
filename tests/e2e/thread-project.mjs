import assert from 'node:assert/strict';
import { realpathSync, renameSync } from 'node:fs';
import { activeChunk } from './web-asset.mjs';
import { join } from 'node:path';
import { makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { until } from './chrome.mjs';
import { createThread, pairDevice } from './cross-environment-inbox.mjs';

export const area = '.m-composer__textarea';
export const send = '.m-composer__row button:enabled';
export const list = '.m-app__link[href="#/threads"]';
export const sheet = 'dialog[open] .m-form';
export const name = '海港样例-' + 'Ruddan_branch_build'.repeat(4);
export const title = '复核中文输入与文件变更 · ' + 'long-thread-title-'.repeat(4);
export const otherDraft = '对照线程独有的未发送草稿';

export async function choose(page, selector, value) {
  await until(() => page.evaluate((s, v) => {
    const el = document.querySelector(s);
    return el && !el.disabled && [...el.options].some(row => row.value === v && !row.disabled);
  }, selector, value), '等待目标选项');
  await page.evaluate((s, v) => {
    const el = document.querySelector(s);
    el.value = v;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, value);
  assert.equal(await page.evaluate(s => document.querySelector(s)?.value, selector), value);
}

export async function prepare(host, width, remote = 'http://127.0.0.1:' + host.port) {
  const mobile = width < 760;
  const project = realpathSync(makeRepo(host.directory, name));
  const other = await createThread(host, '临时对照线程', '已有对话');
  const existing = width === 320;
  if (existing) await host.admin.call('project.open', { path: project });
  // 空的本机收件箱会立刻读取新建表单。桌面测试需要模拟从列表首次打开时读不到该资源。
  const url = mobile ? remote + '/#/inbox' : host.local.url + '/#/threads';
  const page = await host.browser.page(url, mobile, { width, height: width === 320 ? 568 : mobile ? 812 : 880 });
  if (mobile) await pairDevice(page, host, '.m-join', 'controller');
  await page.visible(mobile ? '.m-inbox h1' : '.m-threads__row');
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('[role=status]')].some(el =>
    /刷新后需要重新配对|Refreshing will require pairing again/.test(el.textContent))), false, '此轮配对应能在刷新后恢复');
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), mobile);
  return { page, mobile, width, project, other, existing, directory: host.directory };
}

// 只在本用例临时复制的 Web 目录内暂停提供表单。回环请求可能不受浏览器离线开关影响。
async function withoutForm(directory, check) {
  const assets = join(directory, 'web', 'assets');
  const file = activeChunk(assets, 'LiveThreadForm');
  const source = join(assets, file);
  const paused = join(directory, file);
  renameSync(source, paused);
  try { return await check(file); } finally { renameSync(paused, source); }
}

// 空收件箱首次渲染就会请求表单，必须在打开页面前暂停资源。
export async function retryInboxForm(host) {
  const other = await createThread(host, '临时对照线程', '已有对话');
  const page = await withoutForm(host.directory, async () => {
    const inbox = await host.browser.page(host.local.url + '/#/inbox');
    await inbox.visible('.m-start [role=alert]');
    await inbox.visible('.m-start a[href="#/threads"]');
    return inbox;
  });
  const start = await page.evaluate(() => performance.timeOrigin);
  await page.click('.m-start [role=alert] button');
  await page.visible('.m-start .m-create__body textarea');
  assert.equal(await page.evaluate(() => performance.timeOrigin), start, '首页表单应原地重试');
  await page.click(list);
  await page.visible('.m-threads__row[href="#/threads/' + other + '"]');
  const { threads } = await host.admin.call('thread.list', {});
  assert.deepEqual(threads.map(thread => thread.id), [other], '重试不能创建空线程');
  return { inboxFormRetry: true, keptThreads: true };
}

async function retryForm(view, button) {
  const { page, directory, other } = view;
  await page.click('.m-threads__row[href="#/threads/' + other + '"]');
  await page.fill(area + ':enabled', otherDraft);
  await page.click(list);
  await page.visible(button);
  const start = await page.evaluate(() => performance.timeOrigin);
  await withoutForm(directory, async file => {
    assert.equal(await page.evaluate(name => performance.getEntriesByType('resource')
      .some(entry => new URL(entry.name).pathname === '/assets/' + name), file), false, '打开面板前尚未读取新建表单');
    await page.evaluate(s => document.querySelector(s).focus(), button);
    await page.press('Enter');
    await page.visible('dialog[open] [role=alert]');
    assert.equal(await page.evaluate(() => !!document.querySelector('.m-threads__row')), true);
  });
  await page.click('dialog[open] [data-retry-form]');
  await page.visible(sheet + ' .m-create__project select:has(option[value=add])');
  assert.equal(await page.evaluate(() => performance.timeOrigin), start, '加载失败不能要求刷新整个页面');
}

export async function newProjectThread(view, text, checkPicker) {
  const { page, existing, project } = view;
  await page.click(list);
  await page.visible('.m-threads__row');
  const create = '.m-app__new, .m-threads .m-page-head__side button';
  if (view.mobile) await page.click(create);
  else {
    await retryForm(view, create);
    assert.equal(await page.evaluate(s => document.activeElement === document.querySelector(s), sheet + ' .m-create__project select:has(option[value=add])'), true,
      '打开新建面板后焦点应进入项目选择');
    await page.press('Escape');
    await page.wait(() => !document.querySelector('dialog[open]') && location.hash === '#/threads', 'Esc 放弃创建');
    assert.equal(await page.evaluate(s => document.activeElement === document.querySelector(s), create), true, '关闭后焦点应回到新建按钮');
    await page.press('Enter');
  }
  await choose(page, sheet + ' select:has(option[value=add])', existing ? project : 'add');
  if (!existing) {
    const field = sheet + ' input[placeholder="/path/to/project"]';
    await page.visible(field);
    await page.evaluate(s => document.querySelector(s).select(), field);
    await page.fill(field, project);
  }
  await choose(page, sheet + ' select:has(option[value=root])', 'root');
  await page.visible(sheet + ' [data-model-picker][data-driver=fake]');
  await page.fill(sheet + ' input[required]:not([placeholder="/path/to/project"])', process.execPath);
  await page.fill(sheet + ' .m-create__title input', title);
  const first = sheet + ' textarea[rows="3"]';
  await page.click(first);
  if (text.startsWith('首条')) {
    await page.compose('shoutiao', '首条');
    await page.fill(first, text.slice(2));
  } else await page.fill(first, text);
  if (checkPicker) await checkPicker(view);
  assert.equal(await page.evaluate(s => document.querySelector(s).value, first), text);
  const widths = await page.evaluate(() => {
    const body = document.querySelector('dialog[open] .m-sheet__body');
    return [body.clientWidth, body.scrollWidth];
  });
  assert.ok(widths[1] <= widths[0] + 1, '新建表单不应横向滚动');
  const submit = sheet + ' button[type=submit]:enabled';
  if (view.mobile) await page.click(submit);
  else {
    await page.visible(submit);
    await page.evaluate(s => document.querySelector(s).focus(), submit);
    await page.press('Enter');
  }
}
