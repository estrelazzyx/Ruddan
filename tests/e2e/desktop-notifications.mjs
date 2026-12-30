// FR-NTF-01/02/08. Temporary loopback host and an isolated mock of the system boundary.
// The real desktop bridge is exercised separately by verify-webview.mjs.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { withMobileHost } from './mobile-host.mjs';
import { createThread, verifyWidth } from './cross-environment-inbox.mjs';

const { values } = parseArgs({ options: { dist: { type: 'string' }, screenshots: { type: 'string' } } });
const destination = '/settings/notifications?focus=desktop';
const permission = '[data-setting="desktopAlerts"]';
const search = '[data-find-settings]';

function beforeLoad() {
  if (window !== top || location.hostname !== '127.0.0.1') return;
  const en = innerWidth < 600;
  localStorage.setItem('marina.device.v1', JSON.stringify({
    locale: en ? 'en' : 'zh-CN', pageNotifications: en ? 'off' : 'follow',
  }));
  window.alertFixture = { status: 'default', requests: 0, notices: [], active: false };
  const fixture = window.alertFixture;
  window.webkit = { messageHandlers: { ruddanNotificationsV1: {
    async postMessage(message) {
      if (message.type === 'notification.status') return fixture.status;
      if (message.type === 'notification.request') {
        ++fixture.requests;
        fixture.active = navigator.userActivation.isActive && document.hasFocus();
        fixture.status = en ? 'denied' : 'granted';
        return fixture.status;
      }
      if (message.type === 'notify' && fixture.status === 'granted') { fixture.notices.push(message); return true; }
      throw new Error('Unexpected message');
    },
  } } };
}

async function capture(page, step) {
  await verifyWidth(page);
  if (!values.screenshots) return;
  mkdirSync(values.screenshots, { recursive: true });
  writeFileSync(join(values.screenshots, page.width + '-' + step + '.png'), await page.screenshot());
}

async function openPermission(browser, local, width) {
  const page = { ...await browser.page(local.url + '/#/settings', false, { width, height: width > 600 ? 800 : 650, beforeLoad }), width };
  await page.fill(search, width > 600 ? '系统通知' : 'desktop notifications');
  const choice = '[data-go-setting="' + destination + '"]';
  await page.visible(choice);
  await capture(page, 'search');
  await page.click(choice);
  await page.visible('[data-desktop-alerts]:enabled');
  await page.wait(() => document.activeElement?.hasAttribute('data-desktop-alerts'), '定位到授权按钮');
  assert.equal(await page.evaluate(() => window.alertFixture.requests), 0);
  await page.evaluate(() => document.querySelector('[data-desktop-alerts]').click());
  assert.equal(await page.evaluate(() => window.alertFixture.requests), 0, '程序点击不申请权限');
  await capture(page, 'before');
  await page.click('[data-desktop-alerts]');
  await page.wait(() => window.alertFixture.requests === 1, '点击一次只申请一次');
  assert.equal(await page.evaluate(() => window.alertFixture.active), true);
  return page;
}

await withMobileHost({ dist: values.dist }, async host => {
  const { admin, browser, local } = host;
  const set = (change) => admin.call('settings.update', {
    patch: { notifications: { ...host.app.settings.get().notifications, ...change } },
  });
  await set({ enabled: true, privacyMode: false });
  const page = await openPermission(browser, local, 1280);
  await page.wait(() => document.querySelector('[data-setting=desktopAlerts]')?.textContent.includes('已允许'), '已允许');
  await capture(page, 'granted');
  const background = async () => {
    await browser.page('about:blank');
    await page.wait(() => document.visibilityState === 'hidden', '切换到后台');
  };
  await background();
  await createThread(host, '验证审批入口', 'ask-permission');
  await page.wait(() => window.alertFixture.notices.length === 1, '待办触发一次提醒');
  const [first] = await page.evaluate(() => window.alertFixture.notices);
  const item = (await admin.call('inbox.list', {})).items.find(row => row.threadTitle === '验证审批入口');
  assert.ok(item);
  assert.equal(first.path, '/inbox?item=' + encodeURIComponent(item.id) + '&env=' + host.app.getStatus().environmentId);
  assert.match(first.tag, /^marina:approval/);
  await page.activate();
  await page.evaluate(path => {
    location.hash = path;
    window.dispatchEvent(new CustomEvent('marina:notification-click', { detail: { path } }));
  }, first.path);
  await page.visible('.m-inbox__card[data-target] .m-request--approval');
  await capture(page, 'opened');
  await set({ privacyMode: true });
  await background();
  await createThread(host, '此标题不得显示', 'ask-question');
  await page.wait(() => window.alertFixture.notices.length === 2, '私密模式提醒');
  const second = await page.evaluate(() => window.alertFixture.notices[1]);
  assert.match(second.tag, /^marina:question/);
  assert.match(second.path, /^\/notifications(?:\?|$)/);
  assert.doesNotMatch(JSON.stringify(second), /此标题不得显示/);
  await set({ enabled: false });
  const narrow = await openPermission(browser, local, 380);
  await narrow.wait(() => document.querySelector('[data-setting=desktopAlerts]')?.textContent.includes('Blocked'), '拒绝与系统设置引导');
  await capture(narrow, 'blocked');
  await narrow.evaluate(() => {
    window.alertFixture.status = 'granted';
    window.dispatchEvent(new Event('focus'));
  });
  await narrow.wait(() => document.body.textContent.includes('Notifications are off on this host.'), '恢复授权后显示主机设置');
  await narrow.visible('a[href="#/settings?panel=device&setting=pageAlerts"]');
  await capture(narrow, 'muted');
  await narrow.click('a[href="#/settings?panel=device&setting=pageAlerts"]');
  await narrow.visible('[data-device-alerts]');
  assert.equal(await narrow.evaluate(() => document.querySelector('[data-device-alerts]').value), 'off');
  assert.equal(await narrow.evaluate(() => window.alertFixture.requests), 1);
  const web = await browser.page(local.url + '/#/settings/notifications');
  await web.visible('[data-section=notices]');
  assert.equal(await web.evaluate(selector => !!document.querySelector(selector), permission), false);
  console.log(JSON.stringify({ widths: [1280, 380], request: 'user activation', approve: 'selected exact item',
    privacy: true, denied: true, refresh: true, muted: true, ordinaryBrowser: 'unchanged' }));
});
