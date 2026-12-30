// FR-RMT-01、DP-5。先记下用户能看到的链接位置，再放行设置响应，验证原触点仍然有效。
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { withMobileHost } from './mobile-host.mjs';
import { route } from './loopback-route.mjs';

const links = ['#/settings/notifications', '#/settings/pairing', '#/settings?env=all'];
const settings = '.m-app__link[href="#/settings"]';
const loaded = '.m-settings .m-indexed__body[data-settings-ready="true"]';

async function positions(page) {
  const result = await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    return [...document.querySelectorAll('.m-settings .m-indexed__related a')].map(link => {
      const { x, y, width, height } = link.getBoundingClientRect();
      const point = { x: x + width / 2, y: y + height / 2 };
      return {
        hash: link.hash, point, width, height,
        visible: x >= 0 && y >= 0 && x + width <= innerWidth && y + height <= innerHeight,
        hit: link.contains(document.elementFromPoint(point.x, point.y)),
      };
    });
  });
  assert.deepEqual(result.map(row => row.hash), links);
  assert.ok(result.every(row => row.visible && row.hit), '三个设置入口都在首屏且能命中');
  return result;
}

async function check(browser, link, width, locale) {
  const page = await browser.page(link.url + '/#/threads', width < 1000,
    { width, height: width === 320 ? 568 : width === 375 ? 812 : 880 });
  await page.visible('.m-threads .m-empty');
  if (locale === 'en') {
    await page.evaluate(() => {
      localStorage.setItem('marina.device.v1', JSON.stringify({ locale: 'en' }));
      location.reload();
    });
    await page.wait(() => document.documentElement.lang === 'en' && !!document.querySelector('.m-threads .m-empty'),
      '英文对话列表');
  }
  let before;
  link.pauseDownload();
  try {
    await page.click(settings);
    await page.visible('.m-settings .m-section-nav [data-dest=device]');
    await page.visible('.m-settings a[href="#/settings/pairing"]');
    before = await positions(page);
    assert.equal(await page.evaluate(s => !!document.querySelector(s), loaded), false, '已显示入口，主机设置还在加载');
  } finally {
    link.resumeDownload();
  }
  await page.visible(loaded);
  assert.deepEqual(await positions(page), before, '加载其余设置不能移动通知、配对和多环境入口');

  // page.click 会重新获取坐标，无法发现用户看准位置后按钮却移动的情况。
  const { x, y } = before.find(row => row.hash === '#/settings/pairing').point;
  await page.tap(x, y);
  await page.visible('.m-pair__roles input[value=viewer]');
  assert.equal(await page.evaluate(() => location.hash), '#/settings/pairing');
  await page.click('.m-pair .m-jump-back');
  await page.visible(loaded);
  assert.deepEqual(await positions(page), before, '从配对返回后保留原位置');
  console.log(JSON.stringify({ width, locale, links: before.length, stable: true, pairingAndBack: true }));
}

const { values } = parseArgs({ options: { dist: { type: 'string' } } });
await withMobileHost(values, async ({ admin, browser, local }) => {
  const before = (await admin.call('settings.get', {})).settings;
  const link = await route();
  try {
    link.connect(Number(new URL(local.url).port));
    for (const [width, locale] of [[1280, 'zh-CN'], [320, 'zh-CN'], [375, 'en'], [640, 'en']]) {
      await check(browser, link, width, locale);
    }
    assert.deepEqual((await admin.call('settings.get', {})).settings, before);
  } finally { link.close(); }
});
