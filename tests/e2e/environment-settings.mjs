// FR-OPS-01、02。临时回环网关，独立的主机设置与设备授权，无实际账户、终端或推送。
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { until } from './chrome.mjs';
import { withMobileHost } from './mobile-host.mjs';
import { devicePreferences, notificationEdits } from './device-preferences.mjs';
import { withSecondHost, pairDevice, verifyWidth, waitForHost } from './cross-environment-inbox.mjs';

const area = '.m-rules';
const item = area + ' .m-rules__item';
const select = area + ' select';
const entry = '.m-settings a[href="#/settings?env=all"]';
const reset = area + ' [data-reset]:enabled';
const confirm = area + ' [data-confirm]:enabled';
const all = area + ' [data-all]:enabled';
const single = item + ':only-child input:enabled';
const current = page => page.evaluate(() => localStorage.getItem('marina.device.v1'));
const go = (page, location) => page.evaluate(hash => { window.location.hash = hash; }, location);

async function choose(page, selector, value) {
  await page.visible(selector);
  assert.equal(await page.evaluate((s, v) => {
    const field = document.querySelector(s);
    field.value = v;
    field.dispatchEvent(new Event('change', { bubbles: true }));
    return field.value;
  }, selector, value), value);
}

async function attach(page, b, write = true) {
  const panel = '.m-inbox-hosts';
  await page.click('.m-tools-trigger');
  await page.click('.m-tools a[href="#/inbox?section=hosts"]');
  await page.visible(panel + '[open] input[type=url]');
  await page.fill(panel + ' input[type=url]', b.url);
  await page.click(panel + ' .m-host-address button[type=submit]:enabled');
  const form = panel + ' .m-host-pair';
  await page.visible(form + ' input[type=password]');
  if (write) {
    const grant = await b.admin.call('env.pair.create', { scopes: ['env:read', 'thread:read', 'settings:write'] });
    await page.fill(form + ' input[type=password]', grant.code);
    await page.click(form + ' button[type=submit]:enabled');
  } else await pairDevice(page, b, form, 'controller');
  await waitForHost(page, b.id, 'online');
}

function observe(host) {
  const store = host.app.settings;
  const update = store.update.bind(store);
  const tracker = { writes: [], expected: [], read: () => store.get(), edit: patch => assert.ok(update(patch).ok) };
  store.update = (patch, token, expectedRule) => {
    tracker.writes.push(patch);
    tracker.expected.push(expectedRule);
    if (tracker.reject) return { ok: false, code: 'invalid_params', message: 'test-fixture-only' };
    if (tracker.concurrent) {
      tracker.edit(tracker.concurrent);
      tracker.concurrent = undefined;
    }
    const reply = update(patch, token, expectedRule);
    if (tracker.disconnect) tracker.stopped = host.app.remote.close();
    return reply;
  };
  return tracker;
}

async function capture(page, name) {
  await verifyWidth(page);
  const fits = await page.evaluate(s => [...document.querySelectorAll(s + ', ' + s + ' li')].every(
    row => row.scrollWidth <= row.clientWidth + 1), area);
  assert.ok(fits, name + ' 内容溢出');
  if (!screenshots) return;
  await page.evaluate(async () => {
    window.scrollTo({ top: 0, behavior: 'instant' });
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  writeFileSync(join(screenshots, page.width + '-' + name + '.png'), await page.screenshot());
}

async function results(page, expected) {
  const actual = () => page.evaluate(s => [...document.querySelectorAll(s)].map(node => node.dataset.result), item);
  try { await until(async () => (await actual()).join() === expected.join(), '每台环境结果 ' + expected.join()); }
  catch (error) { assert.deepEqual(await actual(), expected, error.message); }
  await verifyWidth(page);
}

async function preview(page, value, expected, target = all) {
  if (target) await page.click(target);
  if (!['on', 'off'].includes(value)) await choose(page, select, 'idleReclaimMs');
  await choose(page, select + ':has(option[value=""])', value);
  await page.click(area + ' [data-preview]:enabled');
  await results(page, expected);
}

async function open(page, canEdit = true, locale) {
  await go(page, '/settings');
  await page.visible(entry);
  if (locale) await choose(page, '.m-settings select:has(option[value="zh-CN"])', locale);
  await page.click(entry);
  await page.visible(area + '[data-step=choose] ' + '.m-rules__item:nth-child(2)');
  assert.equal(await page.evaluate(s => !!document.querySelector(s + ' input:checked'), area), false);
  assert.deepEqual(await page.evaluate(s => Array.from(document.querySelector(s)?.options ?? [], option => option.value), select),
    canEdit ? ['newThreadsUseWorktree', 'idleReclaimMs'] : []);
  assert.equal(await page.evaluate(() => !!document.querySelector('.m-settings [role=switch], .m-telemetry')), false);
}

async function desktop(a, b) {
  const left = observe(a);
  const right = observe(b);
  const page = { ...await a.browser.page(a.local.url + '/#/inbox'), width: 1280 };
  await attach(page, b);
  await go(page, '/settings');
  await page.visible(entry);
  await page.click('[data-dest=appearance]');
  await choose(page, '.m-settings select:has(option[value="dark"])', 'dark');
  await page.click('[data-dest=device]');
  await choose(page, '.m-settings select:has(option[value="zh-CN"])', 'zh-CN');
  const preference = await current(page);
  assert.equal(JSON.parse(preference).theme, 'dark');
  assert.equal(JSON.parse(preference).locale, 'zh-CN');
  const originalA = left.read();
  const originalB = right.read();
  await open(page);
  await capture(page, 'targets');
  await preview(page, 'on', ['ready', 'ready']);
  await capture(page, 'review');
  await page.click(reset);
  assert.deepEqual([left.writes, right.writes], [[], []], '选择和取消不能触发修改');
  await preview(page, 'on', ['ready', 'ready'], null);
  await page.click(confirm);
  await results(page, ['applied', 'applied']);
  assert.deepEqual([left.writes, right.writes], [[{ newThreadsUseWorktree: true }], [{ newThreadsUseWorktree: true }]]);
  assert.deepEqual(left.read(), { ...originalA, newThreadsUseWorktree: true });
  assert.deepEqual(right.read(), { ...originalB, newThreadsUseWorktree: true });
  assert.equal(await current(page), preference);
  await page.click(reset);

  // 一台改过，一台原本就一样。分别显示两台的实际值，并核对请求数量。
  right.edit({ newThreadsUseWorktree: false });
  await preview(page, 'off', ['ready', 'unchanged']);
  right.edit({ newThreadsUseWorktree: true });
  await page.click(confirm);
  await results(page, ['applied', 'changed']);
  assert.match(await page.evaluate(s => document.querySelector(s + ':last-child').textContent, item), /生效值 · 开启/);
  assert.equal(right.read().newThreadsUseWorktree, true);
  assert.deepEqual([left.writes.length, right.writes.length], [2, 1]);
  right.edit({ newThreadsUseWorktree: false });
  await page.click(reset);

  // 另一窗口在预览之后改动 B。A 仍可提交，B 保留新值。
  await preview(page, '15', ['ready', 'ready']);
  right.edit({ idleReclaimMs: 60_000 });
  await page.click(confirm);
  await results(page, ['applied', 'changed']);
  assert.deepEqual([left.read().idleReclaimMs, right.read().idleReclaimMs], [900_000, 60_000]);
  assert.match(await page.evaluate(s => document.querySelector(s + ':last-child').textContent, item), /1 分钟/);
  await capture(page, 'changed');
  await page.click(reset);

  right.reject = true;
  await preview(page, 'never', ['ready', 'ready']);
  await page.click(confirm);
  await results(page, ['applied', 'rejected']);
  right.reject = false;
  assert.deepEqual([left.read().idleReclaimMs, right.read().idleReclaimMs], [null, 60_000]);
  assert.equal(await page.evaluate(() => document.body.textContent.includes('test-fixture-only')), false);
  await page.click(reset);

  await preview(page, '120', ['ready', 'ready']);
  await b.app.remote.close();
  await results(page, ['ready', 'unavailable']);
  await b.app.remote.listen();
  await page.click(confirm);
  await results(page, ['applied', 'unavailable']);
  assert.deepEqual([left.read().idleReclaimMs, right.read().idleReclaimMs], [7_200_000, 60_000]);
  await page.click(reset);
  await page.visible(item + ':last-child[data-access=editable]');
  assert.deepEqual([left.writes.length, right.writes.length], [5, 2]);

  // 仅 B 的链接。主机保存后断开连接，回复没有到达浏览器。
  await page.click(item + ':last-child a');
  await page.visible(single);
  await page.visible('[data-current]');
  assert.equal(await page.evaluate(() => location.hash), '#/settings?env=' + b.id);
  // 在客户端最后一次读取和服务端更新之间模拟另外一台设备的写入。
  await preview(page, '5', ['ready'], single);
  right.concurrent = { idleReclaimMs: 1_200_000 };
  await page.click(confirm);
  await results(page, ['changed']);
  assert.equal(right.read().idleReclaimMs, 1_200_000);
  assert.match(await page.evaluate(s => document.querySelector(s).textContent, item), /生效值 · 20 分钟/);
  assert.deepEqual(right.expected.at(-1), { idleReclaimMs: 60_000 });
  await page.click(reset);
  await page.visible('[data-current]');
  await preview(page, 'never', ['ready'], single);
  right.disconnect = true;
  await page.click(confirm);
  await results(page, ['unconfirmed']);
  await right.stopped;
  right.disconnect = false;
  assert.equal(right.read().idleReclaimMs, null);
  await b.app.remote.listen();
  await page.click(reset);
  await page.visible(single);
  await page.visible('[data-current]');
  assert.match(await page.evaluate(() => document.querySelector('[data-current]').textContent), /不自动回收/);
  await preview(page, 'never', ['unchanged'], single);
  await page.visible(area + ' [data-confirm]:disabled');
  assert.deepEqual([left.writes.length, right.writes.length], [5, 4]);
  for (const host of [left, right]) {
    assert.deepEqual(host.expected.map(rule => Object.keys(rule)), host.writes.map(patch => Object.keys(patch)));
  }
  assert.equal(await current(page), preference);

  // 另一标签页忘记 B 后再配对同一台主机。旧预览和原先的勾选都不能转给新会话。
  const other = await a.browser.page(a.local.url + '/#/inbox');
  await waitForHost(other, b.id, 'online');
  await open(page);
  await preview(page, '5', ['ready'], item + ':last-child input:enabled');
  await other.click('.m-inbox-hosts > summary');
  await other.click(`.m-host-state[data-environment="${b.id}"] > button`);
  await other.click('.m-host-confirm button:first-of-type');
  await results(page, ['unavailable']);
  await other.click('.m-inbox-hosts[open] > summary');
  await attach(other, b);
  await results(page, ['unavailable']);
  await page.visible(area + ' [data-confirm]:disabled');
  await page.click(reset);
  await page.visible(item + ':nth-child(2)[data-access=editable] input:not(:checked)');
  await page.visible(area + ' [data-preview]:disabled');
  assert.deepEqual([left.writes.length, right.writes.length], [5, 4]);

  const noFallback = async hash => {
    await go(page, hash);
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await page.visible(area + ' [data-unavailable]');
    assert.equal(await page.evaluate(() => !!document.querySelector('.m-settings input, .m-settings select, .m-settings button')), false);
  };
  for (const hash of ['/settings?env=unknown', '/settings?env=', '/settings?env=' + a.id + '&env=' + b.id]) await noFallback(hash);
  for (const hash of ['/settings/pairing?env=' + b.id, '/settings/pairing?env=' + a.id + '&env=' + b.id]) {
    await go(page, hash);
    await page.visible('[data-target-unavailable] a[href="#/settings"]');
    assert.equal(await page.evaluate(() => !!document.querySelector('.m-pair, .m-page form')), false);
    await page.click('[data-target-unavailable] a');
    await page.visible(entry);
  }
  assert.deepEqual(left.read(), { ...originalA, idleReclaimMs: 7_200_000 });
  assert.deepEqual(right.read(), { ...originalB, idleReclaimMs: null });
  return { partialFailure: true, stale: true, conditional: true, noFallback: true, lostReply: true, noReplay: true, preferencesLocal: true,
    rePairInvalidated: true, writes: [left.writes.length, right.writes.length] };
}

async function phone(a, b, width) {
  const mobile = { ...await a.browser.page(a.url + '/#/inbox', true, { width, height: width === 320 ? 568 : 812 }), width };
  const writableB = width === 320;
  await pairDevice(mobile, a, '.m-join', 'viewer');
  await attach(mobile, b, writableB);
  const left = observe(a);
  const right = observe(b);
  await open(mobile, writableB, writableB ? 'zh-CN' : 'en');
  await mobile.visible(item + ':first-child[data-access=readOnly] input:disabled');
  await capture(mobile, 'rights');
  if (!writableB) {
    assert.match(await mobile.evaluate(s => document.querySelector(s).textContent, area), /Read only/);
    await mobile.visible(item + ':last-child[data-access=readOnly] input:disabled');
    await mobile.visible(area + ' [data-all]:disabled');
    assert.equal(await mobile.evaluate(s => !!document.querySelector(s + ' button'), area), false);
    await mobile.click(item + ':last-child a');
    await mobile.visible('[data-current]');
    assert.equal(await mobile.evaluate(() => document.querySelector('#rule-heading').textContent), 'Current rules');
    await mobile.visible(item + ':only-child[data-access=readOnly] input:disabled');
    right.edit({ idleReclaimMs: 60_000 });
    await mobile.click('.m-rules__values button:enabled');
    await mobile.wait(() => document.querySelector('[data-current] dd:last-child')?.textContent === '1 min', '只读设备重新核对 B');
    assert.equal(await mobile.evaluate(s => !!document.querySelector(s + ' select'), area), false);
    await capture(mobile, 'current');
  } else {
    // 当前环境掉线后，已经在线且单独授权的 B 仍允许人工核对与保存。
    await a.app.remote.close();
    await mobile.visible(item + ':first-child[data-access=unavailable] input:disabled');
    await preview(mobile, '5', ['ready']);
    await capture(mobile, 'only-b');
    await mobile.click(confirm);
    await results(mobile, ['applied']);
    await capture(mobile, 'applied');
    await mobile.click(reset);
    await preview(mobile, 'never', ['ready']);
    // 撤销 B 对本手机的访问，不应让 A 获得任何修改。
    const listing = await b.admin.call('session.list', {});
    const [device] = listing.devices;
    await b.admin.call('session.revokeDevice', { deviceId: device.id });
    await results(mobile, ['unavailable']);
    await mobile.visible(area + ' [data-confirm]:disabled');
    assert.deepEqual(right.writes, [{ idleReclaimMs: 300_000 }]);
    assert.equal(right.read().idleReclaimMs, 300_000);
  }
  assert.deepEqual(left.writes, []);
  if (!writableB) assert.deepEqual(right.writes, []);
  return { width, writes: [left.writes.length, right.writes.length], revoked: writableB, noOverflow: true };
}

const { values: { dist, screenshots, device } } = parseArgs({ options: {
  dist: { type: 'string' }, screenshots: { type: 'string' }, device: { type: 'boolean' },
} });
if (screenshots) mkdirSync(screenshots, { recursive: true });
const run = scenario => withMobileHost({ dist }, a => withSecondHost(a, scenario));
if (!device) {
  console.log(JSON.stringify({ desktop: await run(desktop) }));
  for (const width of [320, 375]) console.log(JSON.stringify({ phone: await run((a, b) => phone(a, b, width)) }));
  console.log(JSON.stringify({ notifications: await withMobileHost({ dist }, notificationEdits) }));
}
console.log(JSON.stringify({ device: await run((a, b) => devicePreferences(a, b, { attach, choose, observe })) }));
