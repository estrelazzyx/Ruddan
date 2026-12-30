// FR-OPS-01。使用不同站点来源代表两台设备，只捕获隔离测试页的模拟横幅。
import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { activeChunk } from './web-asset.mjs';
import { join } from 'node:path';
import { until } from './chrome.mjs';
import { createThread, pairDevice, verifyWidth } from './cross-environment-inbox.mjs';

const shortcut = '[data-device-shortcut] [role=switch]';
const quiet = '[data-device-quiet] [role=switch]';
const mode = 'select[data-device-alerts]';
const palette = '.m-palette[open] [role=combobox]';

// 只对本用例的临时静态资源模拟断网。重试不能刷新页面或清空其他设置。
async function retryNotice(page, directory, module, route) {
  const assets = join(directory, 'web', 'assets');
  const file = activeChunk(assets, module);
  const path = join(assets, file);
  const paused = join(directory, file);
  const started = await page.evaluate(() => performance.timeOrigin);
  renameSync(path, paused);
  try {
    if (route === '/settings/notifications') await page.click('.m-settings a[href="#/settings/notifications"]');
    else await page.evaluate(hash => { location.hash = hash; }, route);
    await page.visible('.m-settings [role=alert] [data-notice-retry]');
    await page.visible(route === '/settings/notifications' ? '.m-settings a[href="#/settings"]' : '.m-settings a[href="#/inbox"]');
  } finally { renameSync(paused, path); }
  await page.click('[data-notice-retry]');
  await page.wait(() => !document.querySelector('[data-notice-retry]'), '原地重试通知模块');
  assert.equal(await page.evaluate(() => performance.timeOrigin), started);
}

/** 主机通知规则与本机页面提醒是两层。一个旧标签只准更新刚点的那一项。 */
export async function notificationEdits(host) {
  const page = await host.browser.page(host.local.url + '/#/inbox');
  await page.visible('.m-inbox h1');
  await page.evaluate(() => { location.hash = '/settings'; });
  await page.visible(shortcut);
  await page.visible('.m-settings a[href="#/settings/notifications"]');
  assert.equal(await page.evaluate(() => document.querySelectorAll('.m-settings [data-section="notices"]').length), 0,
    '设置目录不应重复展示整套主机提醒开关');
  await retryNotice(page, host.directory, 'NotificationOptions', '/settings/notifications');
  const option = '.m-settings__group .m-set-list[role=group] .m-switch:first-of-type [role=switch]';
  await page.visible(option + '[aria-checked=true]');
  const changes = { privacyMode: true, kinds: { quota: false }, quietHours: { start: '23:20' } };
  await host.admin.call('settings.update', { patch: { notifications: changes } });
  await page.click(option + '[aria-checked=true]');
  await page.visible(option + '[aria-checked=false]:enabled');
  const value = host.app.settings.get().notifications;
  assert.equal(value.privacyMode, true, '修改审批提醒不能恢复另一台设备刚关闭的标题预览');
  assert.equal(value.kinds.quota, false);
  assert.equal(value.kinds.approval, false);
  assert.equal(value.quietHours.start, '23:20');
  await retryNotice(page, host.directory, 'NotificationCenter', '/notifications');
  await page.visible('.m-notice-history');
  return { privacyPreserved: true, otherKindPreserved: true, quietPreserved: true, reloadedInPlace: true };
}

const banners = page => page.evaluate(() => window.deviceBanners);
const fakeAlerts = page => page.evaluate(() => {
  window.deviceBanners = [];
  window.Notification = class {
    static permission = 'granted';
    constructor(title, { silent }) { window.deviceBanners.push({ title, silent }); }
    close() {}
  };
});

async function keyboard(page) {
  await page.press('k', { control: true });
  await page.visible(palette);
  await page.press('Escape');
  await page.click(shortcut + '[aria-checked=true]');
  await page.visible(shortcut + '[aria-checked=false]');
  await page.press('k', { control: true });
  // 给渲染一帧时间，确认关闭后不会拦截浏览器自己的快捷键。
  await page.evaluate(() => new Promise(done => requestAnimationFrame(done)));
  assert.equal(await page.evaluate(() => !!document.querySelector('.m-app__kbd, .m-palette[open]')), false);
  await page.click('.m-app__palette');
  await page.visible(palette);
  await page.press('Escape');
}

async function localQuietHours(page) {
  // 另一标签页刚改过结束时间，本页还没有接到 storage 事件。
  await page.evaluate(() => {
    const key = 'marina.device.v1';
    const saved = JSON.parse(localStorage.getItem(key) ?? '{}');
    saved.pageQuietHours = { enabled: false, start: '22:00', ...saved.pageQuietHours, end: '06:45' };
    localStorage.setItem(key, JSON.stringify(saved));
  });
  await page.click(quiet + '[aria-checked=false]');
  await page.visible('section:has([data-device-quiet]) input[type=time]');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('marina.device.v1')).pageQuietHours.end),
    '06:45', '开启本机免打扰应保留另一标签页修改的结束时间');
  // 以浏览器本地时间为准，午夜附近也能覆盖当前时刻。
  const bounds = await page.evaluate(() => {
    const fields = document.querySelectorAll('section:has([data-device-quiet]) input[type=time]');
    const now = new Date();
    return Array.from(fields, (field, i) => {
      const value = new Date(now.getTime() + (i ? 5 : -5) * 60_000).toTimeString().slice(0, 5);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      return value;
    });
  });
  assert.equal(bounds.length, 2);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('marina.device.v1')).pageQuietHours),
    { enabled: true, start: bounds[0], end: bounds[1] });
}

export async function devicePreferences(a, b, { attach, choose, observe }) {
  const local = await a.browser.page(a.local.url + '/#/inbox');
  await attach(local, b, false);
  const left = observe(a);
  const right = observe(b);
  const originalA = left.read();
  const originalB = right.read();
  await local.evaluate(() => { location.hash = '/settings'; });
  await local.visible(mode);
  await keyboard(local);
  await choose(local, mode, 'off');
  const start = await local.evaluate(() => performance.timeOrigin);
  await local.evaluate(() => location.reload());
  await until(() => local.evaluate(time => performance.timeOrigin !== time &&
    document.querySelector('select[data-device-alerts]')?.value === 'off', start), '刷新保留设备偏好');
  await local.visible(shortcut + '[aria-checked=false]');
  await fakeAlerts(local);

  const phone = { ...await a.browser.page(a.url + '/#/inbox', true, { width: 320, height: 568 }), width: 320 };
  await pairDevice(phone, a, '.m-join', 'viewer');
  await phone.visible('.m-inbox h1');
  await phone.evaluate(() => { location.hash = '/settings'; });
  await phone.visible(shortcut + '[aria-checked=true]');
  assert.equal(await phone.evaluate(s => document.querySelector(s).value, mode), 'follow');
  await fakeAlerts(phone);
  await localQuietHours(phone);
  await verifyWidth(phone);
  await phone.click(quiet + '[aria-checked=true]');

  // B 只有本地标签页连接。确认它已拉到该条通知，避免只断言“还没等到横幅”。
  const seen = new Set();
  const queue = b.app.ctx.notifications.queue;
  const page = queue.page.bind(queue);
  queue.page = (params, ...args) => {
    const result = page(params, ...args);
    if (params.alertsOnly) for (const record of result.records) seen.add(record.threadTitle);
    return result;
  };
  const background = async () => {
    await a.browser.page('about:blank');
    for (const tab of [local, phone]) await tab.wait(() => document.visibilityState === 'hidden', '测试设备转入后台');
  };
  const send = async (title, text) => {
    await background();
    await createThread(b, 'B-' + title, text);
    await createThread(a, 'A-' + title, text);
    await until(() => seen.has('B-' + title), '设备已从 B 的持久队列拉取 ' + title);
  };
  await send('本页关闭', 'ask-question');
  await until(async () => (await banners(phone)).length === 1, '独立手机继续收到 A 的提醒');
  assert.equal((await banners(phone))[0].silent, false);
  assert.deepEqual(await banners(local), []);

  await choose(local, mode, 'silent');
  await localQuietHours(local);
  await send('本机免打扰', 'ask-permission');
  await until(async () => (await banners(phone)).length === 2, '本机免打扰不影响其他设备');
  assert.deepEqual(await banners(local), []);

  await local.click(quiet + '[aria-checked=true]');
  await send('本机静音', 'ask-permission');
  await until(async () => (await banners(local)).length === 2, '本机收到两台主机的静音提醒');
  const silent = await banners(local);
  assert.ok(silent.every(banner => banner.silent && banner.title.includes('本机静音')), '解除免打扰不能补弹旧提醒');
  await choose(local, mode, 'follow');
  await send('恢复默认', 'fail');
  await until(async () => (await banners(local)).length === 4, '恢复跟随主机规则');
  assert.ok((await banners(local)).slice(2).every(banner => !banner.silent && banner.title.includes('恢复默认')));
  assert.deepEqual([left.writes, right.writes], [[], []]);
  assert.deepEqual([left.read(), right.read()], [originalA, originalB]);
  assert.equal((await b.admin.call('notification.list', {})).records.length, 4);
  return { shortcut: true, saved: true, hostWrites: 0, quietHours: true, silent: 2, normal: 2, queued: 4, independent: true };
}
