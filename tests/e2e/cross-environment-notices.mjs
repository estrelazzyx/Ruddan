// FR-NTF-08、09、11。只在独立浏览器配置里收集模拟横幅，不申请系统权限或登记推送地址。
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { until } from './chrome.mjs';
import { withMobileHost } from './mobile-host.mjs';
import { runOfflineNotices } from './offline-notices.mjs';
import { createThread, pairDevice, verifyWidth, waitForHost, withSecondHost } from './cross-environment-inbox.mjs';

const log = async host => (await host.admin.call('notification.list', { newestFirst: true })).records;
const group = id => '.m-notice-history[data-environment="' + id + '"]';
const target = id => '.m-inbox__card[data-target][data-environment="' + id + '"]';
const open = (page, path) => page.evaluate(route => { location.hash = route; }, path);
const pending = async (host, title) => {
  await until(async () => (await log(host)).some(row => row.threadTitle === title), '主机持久队列出现记录');
  return (await log(host)).find(row => row.threadTitle === title);
};

async function history(a, b, phone) {
  await createThread(a, 'A 独立待办', 'ask-question');
  const thread = await createThread(b, 'B 独立待办', 'ask-question');
  const ra = await pending(a, 'A 独立待办');
  const rb = await pending(b, 'B 独立待办');
  await open(phone, '/notifications');
  await phone.visible('.m-notice-log__item');
  await phone.wait(() => Array.from(document.querySelectorAll('.m-notice-log__item'))
    .some(el => el.textContent.includes('B 独立待办')), 'A 的通知中心也应显示 B 的持久记录');
  await verifyWidth(phone);
  for (const host of [a, b]) await phone.visible(group(host.id) + ' .m-notice-log__item');
  await phone.click(group(b.id) + ' .m-notice-row button');
  await until(async () => (await log(b))[0].state === 'acknowledged', '只标记 B 的通知');
  assert.equal((await log(a))[0].state, 'pending');
  assert.equal((await b.admin.call('inbox.list', {})).items.length, 1);
  await phone.click(group(b.id) + ' .m-notice-log__item');
  await phone.visible(target(b.id));
  await until(() => phone.evaluate((card, id, env) => {
    const query = new URLSearchParams(location.hash.split('?')[1]);
    return query.get('env') === env && query.get('item') === id &&
      document.querySelector(card)?.contains(document.activeElement) &&
      document.querySelectorAll('.m-inbox__card[data-target]').length === 1;
  }, target(b.id), rb.itemId, b.id), '来源与定位必须同时命中 B');
  await phone.visible(target(b.id) + ' a[href="#/threads/' + thread + '?env=' + b.id + '"]');
  const previous = await phone.evaluate(() => location.hash);
  await phone.click('.m-inbox .m-chips .m-chip:nth-child(2)');
  await phone.wait(() => !document.querySelector('[data-target]') && !location.hash.includes('item='), '切换筛选后清除旧定位');
  await open(phone, previous);
  await phone.visible(target(b.id));
  await phone.click(target(b.id) + ' .m-request__options button:first-child:enabled');
  await until(async () => (await log(b))[0].state === 'resolved', '答复后 B 的通知变成已处理');
  assert.equal((await a.admin.call('inbox.list', {})).items[0].id, ra.itemId);
  await open(phone, '/notifications?env=' + b.id);
  await phone.visible(group(b.id) + ' a[href="#/threads/' + thread + '?env=' + b.id + '"]');
  assert.equal(await phone.evaluate(s => !!document.querySelector(s), group(a.id)), false);
  return { independentRead: true, exactCard: true, repeatLink: true, resolvedThread: true };
}

const banners = async (phone, kind) => phone.evaluate(k => window.testBanners.filter(n =>
  n.tag.split(':')[1] === k).map(({ title, body, tag }) => ({ title, body, tag })), kind);

async function clickBanner(phone, tag) {
  await phone.evaluate(value => window.testBanners.find(n => n.tag === value).onclick(), tag);
}

async function notifications(a, b, phone) {
  // 本地替身只保存传给浏览器的字段，让应用照常注册和响应点击。
  await phone.evaluate(() => {
    window.testBanners = [];
    window.Notification = class {
      static permission = 'granted';
      constructor(title, options) {
        Object.assign(this, { title }, options);
        window.testBanners.push(this);
      }
      close() { this.closed = true; }
    };
  });
  const background = async () => {
    await a.browser.page('about:blank');
    await phone.wait(() => document.visibilityState === 'hidden', '手机页面进入后台');
  };
  await background();
  const start = performance.now();
  await Promise.all([createThread(a, 'A 同时审批', 'ask-permission'), createThread(b, 'B 同时审批', 'ask-permission')]);
  await until(async () => (await banners(phone, 'approval')).length === 2, '两个环境的审批横幅均可见');
  const approvalMs = Math.ceil(performance.now() - start);
  assert.ok(approvalMs <= 3000, '两个环境的模拟审批横幅须在 3 秒内收到，实际 ' + approvalMs + ' ms');
  const approvals = await banners(phone, 'approval');
  assert.equal(new Set(approvals.map(n => n.tag)).size, 2, '跨环境同类提醒不能覆盖');
  const bNotice = approvals.find(n => n.title.includes('B 同时审批'));
  assert.ok(bNotice);
  await clickBanner(phone, bNotice.tag);
  await phone.visible(target(b.id) + ' .m-request--approval');
  assert.equal(await phone.evaluate(() => document.querySelector('[data-target] .m-inbox__thread')?.textContent), 'B 同时审批');
  await phone.click(target(b.id) + ' .m-request__options button:first-child:enabled');
  await until(async () => (await log(b)).find(r => r.threadTitle === 'B 同时审批')?.state === 'resolved', 'B 审批同步');
  assert.equal((await log(a)).find(r => r.threadTitle === 'A 同时审批').state, 'pending');

  await b.admin.call('settings.update', { patch: { notifications: { ...b.app.settings.get().notifications, privacyMode: true } } });
  await background();
  await createThread(b, 'B 私密失败', 'fail');
  const failed = await pending(b, 'B 私密失败');
  await until(async () => (await banners(phone, 'failed')).length === 1, '隐私失败提醒');
  const [failure] = await banners(phone, 'failed');
  for (const field of [failed.itemId, failed.threadId, b.id, 'B 私密失败', b.directory, b.url]) {
    assert.ok(field && !JSON.stringify(failure).includes(field), '通用横幅中不应包含主机和事件标识');
  }
  await clickBanner(phone, failure.tag);
  await phone.visible(target(b.id) + '.m-inbox__card--failed');
  assert.equal(await phone.evaluate(() => new URLSearchParams(location.hash.split('?')[1]).get('item')), failed.itemId);
  await phone.click(target(b.id) + ' .m-inbox__actions button:enabled');
  await phone.wait(() => !document.querySelector('.m-inbox__card--failed'), '已处理私密失败项');
  await background();
  await b.app.remote.close();
  await waitForHost(phone, b.id, 'offline');
  const project = makeRepo(b.directory, 'private-project');
  for (let i = 1; i <= 5; i++) {
    await createThread(b, 'B 私密就绪 ' + i, '完成', project);
    await pending(b, 'B 私密就绪 ' + i);
    if (i === 2) {
      await createThread(b, 'B 插入提问', 'ask-question');
      await pending(b, 'B 插入提问');
    }
  }
  const ready = (await log(b)).filter(r => r.kind === 'ready');
  assert.equal(ready.length, 5);
  assert.ok(Math.max(...ready.map(r => r.at)) - Math.min(...ready.map(r => r.at)) < 60000);
  assert.deepEqual(await banners(phone, 'ready'), []);
  await b.app.remote.listen();
  await waitForHost(phone, b.id, 'online');
  await until(async () => (await banners(phone, 'ready')).length > 0, '恢复后按游标补拉');
  const merged = await banners(phone, 'ready');
  assert.equal(merged.length, 1);
  assert.match(merged[0].title, /5/);
  assert.doesNotMatch(JSON.stringify(merged), /B 私密|private-project/);
  await clickBanner(phone, merged[0].tag);
  await phone.visible(group(b.id) + ' .m-notice-log__item');
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-notice-log__item').length), 5, '合并提醒中不能夹带其他类别');
  const grouped = await phone.evaluate(() => location.hash);
  assert.match(grouped, /&kind=ready&count=5&offsets=1\.2\.4\.5\.6&source=[a-f0-9]{32}$/);
  assert.ok(!grouped.includes(b.id));
  const before = await phone.evaluate(() => { location.reload(); return performance.timeOrigin; });
  await until(() => phone.evaluate(previous => performance.timeOrigin !== previous && document.readyState === 'complete' &&
    document.querySelectorAll('.m-notice-log__item').length === 5, before), '刷新后仍能从原主机还原五条记录');
  assert.equal(await phone.evaluate(() => location.hash), grouped);
  await verifyWidth(phone);
  const hrefs = await phone.evaluate(() => Array.from(document.querySelectorAll('.m-notice-log__item'), a => a.getAttribute('href')));
  assert.deepEqual(hrefs.sort(), ready.map(row => '#/review/' + row.threadId + '?env=' + b.id).sort());
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-notice-history').length), 1);
  await phone.click(group(b.id) + ' .m-notice-actions button');
  await until(async () => (await log(b)).filter(r => r.kind === 'ready' && r.state === 'acknowledged').length === 5, 'B 批量已读');
  assert.equal((await log(b)).find(r => r.threadTitle === 'B 插入提问').state, 'pending');
  assert.equal((await b.admin.call('inbox.list', {})).items.filter(r => r.kind === 'review').length, 5);
  assert.ok((await log(a)).every(r => r.state === 'pending'));
  await phone.click(group(b.id) + ' .m-notice-log__item');
  await phone.visible('.m-inbox-source');
  await phone.visible('.m-review');
  assert.ok(await phone.evaluate(env => location.hash.endsWith('?env=' + env), b.id));
  const primary = (await log(a)).find(r => r.threadTitle === 'A 独立待办');
  const privatePath = '/notifications?after=' + (primary.revision - 1) + '&kind=' + primary.kind + '&count=1';
  await open(phone, privatePath);
  await phone.visible(target(a.id));
  assert.equal(await phone.evaluate(() => new URLSearchParams(location.hash.split('?')[1]).get('item')), primary.itemId);
  await open(phone, privatePath.replace('kind=question', 'kind=failed'));
  await phone.wait(() => /已失效|no longer available/i.test(document.querySelector('.m-notice-history')?.textContent), '错位游标不能改投最新一条');
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-notice-log__item').length), 0);
  await open(phone, privatePath + '&after=0');
  await phone.wait(() => /链接无效|link is invalid/i.test(document.querySelector('.m-settings [role=status]')?.textContent),
    '重复游标不应用于任何主机');
  await open(phone, '/inbox?item=' + encodeURIComponent(primary.itemId) + '&env=');
  await phone.visible('.m-inbox-unavailable');
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-inbox__card').length), 0);
  const [device] = (await b.admin.call('session.list', {})).devices;
  await b.admin.call('session.revokeDevice', { deviceId: device.id });
  await open(phone, '/inbox');
  await waitForHost(phone, b.id, 'revoked');
  await open(phone, '/inbox?item=' + encodeURIComponent(primary.itemId) + '&env=' + b.id);
  await phone.visible('.m-inbox-unavailable');
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-inbox__card').length), 0);
  await open(phone, grouped);
  await phone.wait(() => /不可用|无法读取|unavailable/i.test(document.querySelector('.m-settings [role=status]')?.textContent),
    '已撤销来源不显示主环境的同名记录');
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-notice-history').length), 0);
  await open(phone, '/notifications');
  await phone.visible(group(a.id) + ' .m-notice-log__item');
  assert.ok((await log(a)).every(r => r.state === 'pending'));
  return { approvalMs, separateBanners: true, privateDirect: true, mergedBanners: merged.length,
    readyRecords: ready.length, syncedAfterOffline: true, batchReadIsolated: true,
    reloadGroup: true, primaryPrivate: true, staleCursor: true, revokedSource: true };
}

async function scenario(a, b) {
  const phone = { ...await a.browser.page(a.url + '/', true), width: 375 };
  await pairDevice(phone, a, '.m-join');
  await phone.click('.m-inbox-hosts > summary');
  await phone.fill('.m-host-address input[type=url]', b.url);
  await phone.click('.m-host-address button[type=submit]:enabled');
  await pairDevice(phone, b, '.m-host-pair');
  await waitForHost(phone, b.id, 'online');
  const result = await history(a, b, phone);
  return { ...result, ...await notifications(a, b, phone) };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dist: { type: 'string' }, extended: { type: 'boolean' } } });
  const result = await withMobileHost({ dist: values.dist }, a => withSecondHost(a, scenario));
  if (values.extended) {
    result.primaryOffline = [await runOfflineNotices(values.dist, false), await runOfflineNotices(values.dist, true)];
  }
  console.log(JSON.stringify(result, null, 2));
}
