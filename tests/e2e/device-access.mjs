// DP-5、FR-RMT-09。只连接临时回环主机。配对、批准、撤销走产品页面，不记录配对码。
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { until } from './chrome.mjs';
import { withMobileHost } from './mobile-host.mjs';
import { addHost, createThread, verifyReceipt, verifyWidth, withSecondHost } from './cross-environment-inbox.mjs';
import { choose, sheet } from './thread-project.mjs';

const viewer = '.m-pair__roles input[value=viewer]';
const joinField = '.m-join input[type=password]';
const settings = '.m-app__link[href="#/settings"]';
const changeMode = sheet + ' .m-mode select';
const noThreadEdits = [
  '.m-request button', '.m-request input', '.m-composer__textarea', '.m-thread__more', '.m-mode select:enabled',
  '.m-thread__actions button[title*="终端"]', '.m-thread__actions .m-btn--danger',
];
const exists = (page, selector) => page.evaluate(s => !!document.querySelector(s), selector);
const contents = (page, selector) => page.evaluate(s => document.querySelector(s)?.innerText, selector);
const queue = async host => (await host.admin.call('inbox.list', {})).items.map(item => item.id).sort();

async function capture(page, name) {
  await verifyWidth(page);
  if (!values.screenshots) return;
  await page.activate();
  writeFileSync(join(values.screenshots, name + '.png'), await page.screenshot());
}

async function authorize(host, phone) {
  await host.click('.m-settings a[href="#/settings/pairing"]');
  await host.visible(viewer);
  assert.match(await contents(host, '.m-pair__roles'), /系统账户权限操作终端/);
  await host.click(viewer);
  assert.ok(await exists(host, viewer + ':checked'));
  assert.equal(await exists(host, '.m-pair__extras input:checked'), false);
  await host.click('.m-pair__generate button:enabled');
  await host.visible('.m-pair__code');
  await phone.fill(joinField, await contents(host, '.m-pair__code'));
  await phone.click('.m-join button[type=submit]:enabled');
  await phone.wait(() => document.querySelector('.m-join h1')?.textContent === '等待主机批准', '等待桌面确认');
  assert.equal(await exists(phone, '.m-inbox,.m-thread'), false);
  await host.activate();
  await host.click('.m-pair__incoming a');
  await host.click('.m-pair__row--pending .m-btn--primary:enabled');
  await host.visible('.m-pair__row:not(.m-pair__row--pending) .m-btn--danger');
  // 等待批准的页面只在前台轮询。回到手机后让它自行连接。
  await phone.activate();
  await phone.visible('.m-inbox .m-request--approval');
  await phone.visible('.m-inbox .m-request--question');
}

async function checkViewer(page, source) {
  for (const kind of ['approval', 'question']) {
    const request = source + ' .m-request--' + kind;
    await page.visible(request + ' small');
    assert.match(await contents(page, request), /此设备在当前环境中只读/);
  }
  assert.equal(await exists(page, source + ' :is(button,input,textarea,.m-snooze)'), false, '只读环境不提供答复或稍后处理');
  assert.equal(await exists(page, 'a[href^="#/threads?new=1"]'), false);
  await verifyWidth(page);
}

async function revoke(host, a, phone, other) {
  await host.click('.m-pair__row:not(.m-pair__row--pending) .m-btn--danger:enabled');
  const confirm = 'dialog[open] .m-btn--danger:enabled';
  await host.visible(confirm);
  assert.equal(a.app.remote.authenticated, 2, '在确认前保留两个已授权窗口');
  const start = performance.now();
  await host.click(confirm);
  await Promise.all([phone.visible(joinField), other.visible(joinField),
    until(() => a.app.remote.authenticated === 0, '两个窗口都断开')]);
  const elapsed = Math.ceil(performance.now() - start);
  assert.ok(elapsed <= 5000, '主机撤销后两个窗口应在 5 秒内回到配对页，实际 ' + elapsed + ' ms');
  for (const page of [phone, other]) {
    assert.equal(await exists(page, '.m-inbox,.m-thread,.m-transcript,.m-request,.m-host-state,.m-toast'), false);
  }
  await host.visible('.m-pair__revoked');
  await host.click('.m-pair__revoked > summary');
  await host.visible('.m-pair__revoked-list li:only-child');
  const reload = { ...await a.browser.page(a.url + '/#/inbox', true), width: 375 };
  await reload.visible(joinField);
  assert.equal(await exists(reload, '.m-inbox,.m-thread'), false);
  assert.equal(a.app.remote.authenticated, 0, '再次打开只显示配对入口');
  return elapsed;
}

async function roles(a, b) {
  await createThread(a, '只读主机 · 待答复', 'ask-question');
  await createThread(a, '只读主机 · 待审批', 'ask-permission');
  await createThread(b, '可回复主机 · 待答复', 'ask-question');
  await until(async () => (await queue(a)).length === 2 && (await queue(b)).length === 1, '各自生成待办');
  const original = await queue(a);
  const host = await a.browser.page(a.local.url + '/#/settings');
  const phone = { ...await a.browser.page(a.url + '/#/inbox', true, { width: 320, height: 568 }), width: 320 };
  const left = '.m-inbox__card[data-environment="' + a.id + '"]';
  const right = '.m-inbox__card[data-environment="' + b.id + '"]';
  await authorize(host, phone);
  await checkViewer(phone, left);
  await addHost(phone, b, 'responder');
  await checkViewer(phone, left);
  await capture(phone, 'readonly');
  const other = { ...await a.browser.page(a.url + '/#/inbox'), width: 1280 };
  await other.visible(right + ' .m-request__options button:enabled');
  await checkViewer(other, left);
  await phone.click(right + ' .m-request__options button:first-child:enabled');
  await verifyReceipt(phone, b);
  await other.wait(() => document.querySelectorAll('.m-inbox__card').length === 2, '另一窗口只移除 B 的提问');
  assert.deepEqual(await queue(b), []);
  assert.deepEqual(await queue(a), original);
  await phone.click(left + ':has(.m-request--approval) .m-inbox__thread');
  await phone.visible('.m-thread .m-request--approval small');
  assert.equal(await exists(phone, '.m-toast--success'), false, '离开收件箱时应撤下原主机的成功回执');
  assert.equal(await phone.evaluate(() => {
    const tools = [...document.querySelectorAll('.m-thread__actions button')].filter(el => el.getClientRects().length);
    return tools.length > 0 && tools.every(el => {
      const rect = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    });
  }), true, '刚打开只读线程时工具栏不能被上一页的回执挡住');
  assert.match(await contents(phone, '.m-thread .m-request--approval'), /此设备在当前环境中只读/);
  assert.match(await contents(phone, '.m-thread .m-composer__hint'), /此设备在当前环境中只读/);
  assert.equal(await exists(phone, '.m-thread :is(' + noThreadEdits.join(',') + ')'), false, '只读线程不提供写操作');
  await capture(phone, 'thread');
  await other.click(settings);
  await other.visible('.m-settings select:has(option[value=en])');
  assert.equal(await exists(other, '.m-settings :is(a[href="#/settings/pairing"],select:has(option[value=fullAccess]))'), false);
  await other.click('.m-app__link[href="#/inbox"]');
  await checkViewer(other, left);
  const revokeMs = await revoke(host, a, phone, other);
  assert.deepEqual(await queue(a), original);
  await host.click('.m-app__link[href="#/inbox"]');
  await host.visible('.m-request--approval button:enabled');
  await host.visible('.m-request--question button:enabled');
  return { explicitApproval: true, primaryReadOnly: true, secondaryResponded: true, receiptSource: true,
    toolbarReachable: true, revokeMs, revokedTabs: 2, reopenedUnpaired: true, hostQueueUnchanged: original.length };
}

// 在主机侧检查设置、新建时的工作树选择和完全访问警告。不启动任何程序。
async function worktree(a) {
  const path = realpathSync(makeRepo(a.directory, '工作树说明'));
  await a.admin.call('project.open', { path });
  const languages = [
    { width: 320, locale: 'zh-CN', boundary: /不隔离进程.*不限制系统权限/, user: /系统账户权限.*无需逐次确认/ },
    { width: 1280, locale: 'en', boundary: /not isolate processes or limit system permissions/, user: /system account running Ruddan without asking/ },
  ];
  for (const { width, locale, boundary, user } of languages) {
    const page = { ...await a.browser.page(a.local.url + '/#/settings', width === 320,
      { width, height: width === 320 ? 568 : 880 }), width };
    const language = '.m-settings select:has(option[value=en])';
    await choose(page, language, locale);
    await page.click('[data-dest=environment]');
    await page.visible('.m-settings select:has(option[value=fullAccess]):enabled');
    assert.match(await contents(page, '.m-settings'), boundary);
    await verifyWidth(page);
    await page.click('.m-app__link[href="#/threads"]');
    await page.click('.m-app__new, .m-threads .m-page-head__side button');
    await choose(page, sheet + ' select:has(option[value=add])', path);
    const workspace = sheet + ' select:has(option[value=root])';
    await choose(page, workspace, 'new');
    const hint = await page.evaluate(s => {
      const el = document.querySelector(s);
      const p = document.getElementById(el.getAttribute('aria-describedby'));
      return p && !!p.getClientRects().length && p.scrollWidth <= p.clientWidth + 1 ? p.innerText : '';
    }, workspace);
    assert.match(hint, boundary, '选择工作树后必须显示进程与权限说明，并关联选择器');
    await capture(page, 'worktree-' + width);
    await choose(page, workspace, 'root');
    assert.equal(await exists(page, workspace + '[aria-describedby]'), false);
    assert.doesNotMatch(await contents(page, sheet), boundary);
    await choose(page, changeMode, 'fullAccess');
    assert.match(await contents(page, sheet), user, '完全访问必须说明主机系统账户权限');
    await choose(page, changeMode, 'supervised');
    assert.doesNotMatch(await contents(page, sheet), user);
    await page.press('Escape');
  }
  return languages.map(({ width, locale }) => ({ width, locale }));
}

const { values } = parseArgs({ options: { dist: { type: 'string' }, screenshots: { type: 'string' } } });
if (values.screenshots) mkdirSync(values.screenshots, { recursive: true });
await withMobileHost({ dist: values.dist }, async a => {
  console.log(JSON.stringify(await withSecondHost(a, roles)));
  console.log(JSON.stringify({ worktree: await worktree(a) }));
});
