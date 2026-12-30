// A 提供页面，B 提供另一份队列。两种配置均在全新临时浏览器中测试，不申请推送许可。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { makeRepo, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { until } from './chrome.mjs';
import { withMobileHost } from './mobile-host.mjs';
import { createThread, pairDevice, verifyWidth, waitForHost, withSecondHost } from './cross-environment-inbox.mjs';

async function check(a, b, shell) {
  const phone = { ...await a.browser.page(a.url + '/', true), width: 375 };
  await pairDevice(phone, a, '.m-join');
  if (shell) {
    await phone.evaluate(async () => {
      await navigator.serviceWorker.register('/marina-sw.js', { updateViaCache: 'none' });
    });
    await phone.wait(() => !!navigator.serviceWorker.controller, '离线页面资源已接管');
    const cached = await phone.evaluate(async () => {
      const name = (await caches.keys()).find(key => key.startsWith('marina-shell-'));
      return (await (await caches.open(name)).keys()).map(r => new URL(r.url).pathname);
    });
    // 通知记录与设置按需加载两个脚本，共用一份样式。逐个核对，不能用一个脚本代表整个通知页。
    const files = cached.filter(url => url.startsWith('/assets/'))
      .map(url => url.slice('/assets/'.length).replace(/-[\w-]+(?=\.(?:js|css)$)/i, ''));
    for (const file of ['NotificationCenter.js', 'NotificationOptions.js', 'notifications.css',
      'EnvironmentRules.js', 'EnvironmentRules.css']) {
      const present = file === 'notifications.css' ? files.some(name => name.toLowerCase() === file) : files.includes(file);
      assert.ok(present, '离线资源应包含 ' + file);
    }
  }
  await phone.click('.m-inbox-hosts > summary');
  await phone.fill('.m-host-address input[type=url]', b.url);
  await phone.click('.m-host-address button[type=submit]:enabled');
  await pairDevice(phone, b, '.m-host-pair', shell ? 'viewer' : 'responder');
  await waitForHost(phone, b.id, 'online');
  const primary = '.m-inbox__card[data-environment="' + a.id + '"]';
  const name = '.m-host-state[data-environment="' + a.id + '"] bdi';
  await createThread(a, '主页面离线时查看的提问', 'ask-question');
  await phone.visible(primary + ' .m-request--question button:enabled');
  const primaryName = await phone.evaluate(s => document.querySelector(s).textContent, name);
  assert.ok(primaryName && !primaryName.includes(a.id), '断开前应显示主环境名');
  await createThread(b, '主页面离线时查看的提问', 'ask-question');
  await phone.visible('.m-inbox__card[data-environment="' + b.id + '"]');
  if (!shell) assert.equal(await phone.evaluate(() => !!navigator.serviceWorker.controller), false);
  await a.app.remote.close();
  await waitForHost(phone, a.id, 'offline');
  await phone.evaluate(() => { location.hash = '/notifications'; });
  const row = '.m-notice-history[data-environment="' + b.id + '"] .m-notice-row';
  await phone.visible(row + ' .m-notice-log__item');
  await phone.visible('.m-notice-history[data-environment="' + a.id + '"] [role=status]');
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-notice-history [role=alert]').length), 0);
  await verifyWidth(phone);
  if (shell) {
    assert.equal(await phone.evaluate(s => document.querySelector(s + ' button') === null, row), true);
  } else {
    await phone.click(row + ' button:enabled');
    await until(async () => (await b.admin.call('notification.list', {})).records[0]?.state === 'acknowledged',
      '主环境断线不阻塞 B 标为已读');
  }
  await phone.click(row + ' .m-notice-log__item');
  await phone.visible('.m-inbox__card[data-target][data-environment="' + b.id + '"]');
  assert.equal(await phone.evaluate(s => !!document.querySelector(s), primary), false, '定位 B 的通知时不混入同名的 A 提问');
  assert.equal((await b.admin.call('inbox.list', {})).items.length, 1);
  // 之前未访问过环境规则。A 断开后，首次打开也应能查看 B 的当前值。
  await phone.evaluate(() => { location.hash = '/settings?env=all'; });
  await phone.visible('.m-rules__item:first-child[data-access=unavailable]');
  await phone.click('.m-rules__item:nth-child(2)[data-access=readOnly] a');
  await phone.visible('.m-rules [data-current]');
  assert.equal(await phone.evaluate(() => location.hash), '#/settings?env=' + b.id);
  assert.equal(await phone.evaluate(() => !!document.querySelector('.m-rules [data-preview]')), false);
  await verifyWidth(phone);
  // 变更产生在主站断开之后。界面可以事先准备，文件差异只能来自仍在线的 B。
  const project = makeRepo(b.directory, '离线后待审查');
  const id = await createThread(b, 'B 的新审查', '回合已完成', project);
  write(join(project, 'src/a.js'), 'console.log("only-remote-review")\n');
  await phone.evaluate(() => { location.hash = '/inbox'; });
  await phone.click(`.m-inbox__card--review a[href="#/review/${id}?env=${b.id}"]`);
  await phone.wait(() => !!document.querySelector('.m-review__diff,.m-page.m-error'), '首次查看 B 的变更');
  assert.ok(await phone.evaluate(() => document.querySelector('.m-review__diff')?.textContent.includes('only-remote-review')),
    '主站离线后首次进入 B 的变更页仍应看到真实差异');
  await verifyWidth(phone);
  await phone.click('.m-inbox-source a');
  await phone.visible('.m-inbox__card--review');
  await waitForHost(phone, a.id, 'offline');
  assert.equal(await phone.evaluate(s => document.querySelector(s).textContent, name), primaryName, '返回时保留主环境名');
  await phone.visible(primary + ' .m-request--question button:disabled');
  assert.equal(await phone.evaluate(s => !!document.querySelector(s + ' button:enabled'), primary), false);
  assert.equal((await a.admin.call('inbox.list', {})).items.length, 1);
  await verifyWidth(phone);
  return { shell, role: shell ? 'viewer' : 'responder', foundLinkedNotice: true, correctCard: true,
    coldRules: true, coldReview: true, offlinePrimaryAfterReturn: true };
}

export async function runOfflineNotices(dist, shell) {
  return withMobileHost({ dist }, a => withSecondHost(a, (primary, secondary) => check(primary, secondary, shell)));
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dist: { type: 'string' }, shell: { type: 'boolean' } } });
  console.log(JSON.stringify(await runOfflineNotices(values.dist, !!values.shell), null, 2));
}
