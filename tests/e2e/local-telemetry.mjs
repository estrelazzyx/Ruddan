// FR-SEC-06。只用临时服务、模拟驱动与全新浏览器，真实下载限制在用例自己的目录。
import assert from 'node:assert/strict';
import { readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { LOCAL_SCOPES } from '@marina/contracts';
import { until } from './chrome.mjs';
import { createThread, withSecondHost } from './cross-environment-inbox.mjs';
import { verifyHostCounts, withPairedClient } from './telemetry-hosts.mjs';
import { withMobileHost } from './mobile-host.mjs';

const area = '.m-telemetry';
const switches = area + ' [role=switch]';
const choice = key => area + ' [data-item="' + key + '"] [role=switch]';
const preview = area + '__preview';
const current = page => page.evaluate(s => document.querySelector(s)?.textContent, preview);
const change = async (page, key, enabled) => {
  const selector = choice(key);
  await page.visible(selector + '[aria-checked="' + !enabled + '"]:enabled');
  await page.click(selector);
  await page.visible(selector + '[aria-checked="' + enabled + '"]:enabled');
};
const show = async page => {
  await page.click(area + '__actions button:first-child:enabled');
  await page.visible(preview);
  return JSON.parse(await current(page));
};
async function download(page, downloads) {
  await page.click(area + '__actions button:last-child:enabled');
  const bytes = await downloads.next();
  assert.ok(bytes > 0, '浏览器不能生成空文件');
  const raw = readFileSync(join(downloads.directory, 'ruddan-telemetry.json'), 'utf8');
  assert.equal(Buffer.byteLength(raw), bytes, '落盘字节数与下载完成事件一致');
  assert.equal(raw, await current(page), '下载与预览逐字一致');
  return JSON.parse(raw);
}

async function verifyDesktop(page) {
  // 页面端使用测试替身。原生端由隐藏 WebKit 用例单独接收并保存到临时目录。
  await page.evaluate(() => {
    window.__marinaDesktop = true;
    window.savedUsage = [];
    window.webkit = { messageHandlers: { marina: { postMessage: async payload => {
      window.savedUsage.push(payload);
      if (window.savedUsage.length === 3) throw new Error('private-filename');
      return window.savedUsage.length === 1;
    } } } };
  });
  const button = area + '__actions button:last-child:enabled';
  const error = area + ' [role=alert]';
  for (let i = 1; i <= 3; i++) {
    await page.click(button);
    await until(() => page.evaluate(count => window.savedUsage.length === count, i), '本机窗口接收 JSON');
    await page.visible(button);
    const raw = await current(page);
    assert.deepEqual(await page.evaluate(() => window.savedUsage.at(-1)), { type: 'telemetry.save', json: raw });
    assert.ok(raw, '取消或失败后预览仍可用');
    const warning = await page.evaluate(s => document.querySelector(s)?.textContent, error);
    if (i < 3) assert.equal(warning, undefined);
    else {
      assert.match(warning, /writable folder/);
      assert.ok(!warning.includes('private-filename'));
    }
  }
  await page.evaluate(() => { delete window.webkit; delete window.__marinaDesktop; delete window.savedUsage; });
}

async function verifyRemote(server) {
  const { browser, admin, port } = server;
  const scopes = [...LOCAL_SCOPES, 'settings:write'];
  await withPairedClient(server, { scopes }, async client => {
    const off = { version: false, operatingSystem: false, usageCounts: false, featureUsage: false, crashReports: false };
    assert.deepEqual((await client.call('settings.get', {})).settings.telemetry, off);
    assert.deepEqual((await client.call('settings.update', { patch: { keepDays: 17 } })).settings.telemetry, off);
    await assert.rejects(client.call('telemetry.export', {}), { code: 'permission_denied' });
    await assert.rejects(client.call('telemetry.configure', { item: 'version', enabled: true }), { code: 'permission_denied' });
    await assert.rejects(client.call('settings.update', { patch: { telemetry: off } }), { code: 'permission_denied' });
  });
  const remote = await browser.page('http://127.0.0.1:' + port + '/', true);
  await remote.fill('.m-join input[type=password]', (await admin.call('env.pair.create', { scopes })).code);
  await remote.click('.m-join button[type=submit]:enabled');
  await remote.visible('.m-inbox h1');
  await remote.evaluate(() => { location.hash = '/settings?panel=privacy'; });
  await remote.visible('.m-telemetry h2');
  assert.equal(await remote.evaluate(() => document.querySelectorAll('.m-telemetry button').length), 0);
}

async function scenario(host) {
  const { browser, admin, local, app } = host;
  const downloads = await browser.downloads();
  const { directory } = downloads;
  const page = await browser.page(local.url + '/#/settings', true);
  await page.click('[data-dest=privacy]');
  await page.visible(switches);
  assert.deepEqual(await page.evaluate(s => Array.from(document.querySelectorAll(s), el => el.getAttribute('aria-checked')), switches),
    Array(5).fill('false'));
  await createThread(host, '授权之前的操作', 'done');
  assert.deepEqual(await show(page), { schemaVersion: 1 });
  await change(page, 'usageCounts', true);
  assert.equal(await current(page), undefined);
  await change(page, 'featureUsage', true);
  await change(page, 'version', true);
  const id = await createThread(host, 'private-title', 'ask-question');
  await until(async () => (await admin.call('telemetry.export', {})).featureUsage.questionsAsked === 1, '提问进入计数');
  const expected = {
    schemaVersion: 1, version: app.getStatus().version,
    usageCounts: { threadsCreated: 1, turnsStarted: 1 },
    featureUsage: { approvalsRequested: 0, questionsAsked: 1, checkpointsSaved: 0 },
  };
  assert.deepEqual(await show(page), expected);
  const file = join(directory, 'ruddan-telemetry.json');
  const first = await download(page, downloads);
  assert.deepEqual(first, expected);
  // 无头 Chrome 的不同版本对同名文件可能覆盖或改名。保留首份以便对照。
  const saved = join(directory, 'first.json');
  renameSync(file, saved);
  for (const field of [host.directory, 'private-title', 'ask-question', id, app.getStatus().environmentId]) {
    assert.ok(!JSON.stringify(first).includes(field));
  }
  await page.evaluate(() => {
    const picker = document.querySelector('select:has(option[value="en"])');
    picker.value = 'en';
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.wait(() => document.querySelector('.m-telemetry h2')?.textContent === 'Usage data', '英文设置说明');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  await change(page, 'usageCounts', false);
  await change(page, 'operatingSystem', true);
  await change(page, 'crashReports', true);
  await admin.call('telemetry.configure', { item: 'version', enabled: false });
  await change(page, 'featureUsage', false);
  await page.visible(choice('version') + '[aria-checked=false]');
  const reduced = { schemaVersion: 1, operatingSystem: process.platform,
    crashReports: { uncaughtExceptions: 0, unhandledRejections: 0 } };
  assert.deepEqual(await show(page), reduced);
  assert.deepEqual(await download(page, downloads), reduced);
  renameSync(file, join(directory, 'second.json'));
  assert.deepEqual(JSON.parse(readFileSync(saved, 'utf8')), expected);
  // 另一个本机窗口刚撤销了权限。直接按原页面的下载按钮，不能再出现已撤销的字段。
  await admin.call('telemetry.configure', { item: 'operatingSystem', enabled: false });
  const remaining = { schemaVersion: 1, crashReports: reduced.crashReports };
  assert.deepEqual(await download(page, downloads), remaining);
  await page.visible(choice('operatingSystem') + '[aria-checked=false]');
  assert.deepEqual(JSON.parse(await current(page)), remaining);
  await verifyDesktop(page);
  await verifyRemote(host);
  assert.deepEqual(await admin.call('telemetry.export', {}), remaining);
  await change(page, 'crashReports', false);
  assert.deepEqual(await show(page), { schemaVersion: 1 });
  return { defaultOff: true, items: 5, actualJsonFiles: 3, matchedPreviews: true, noContents: true,
    noHistory: true, independentWindows: true, remoteControls: false, remoteWithSettingsWriteDenied: true,
    desktopSaveCancelAndFailure: true, locales: ['zh-CN', 'en'] };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dist: { type: 'string' }, extended: { type: 'boolean' } } });
  const options = { dist: values.dist };
  const result = await withMobileHost(options, scenario);
  if (values.extended) result.cross = await withMobileHost(options, a => withSecondHost(a, verifyHostCounts));
  console.log(JSON.stringify(result, null, 2));
}
