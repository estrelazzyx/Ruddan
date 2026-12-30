// FR-RMT-01、FR-INB-01、FR-NTF-09。手机从导航进入两个已配对环境，再从实际的详情和通知返回。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { makeRepo, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { until } from './chrome.mjs';
import { addHost, createThread, pairDevice, verifyWidth, withSecondHost } from './cross-environment-inbox.mjs';
import { withMobileHost } from './mobile-host.mjs';

const bell = '.m-app__top a[href="#/notifications"]';
const settings = '.m-app__dock a[href="#/settings"]';
const inbox = '.m-app__dock a[href="#/inbox"]';
const rules = '.m-settings a[href="#/settings?env=all"]';
const hosts = '.m-inbox-hosts > summary';
const preferences = '.m-notices a[href="#/settings/notifications"]';
const fromSettings = '.m-settings a[href="#/settings/notifications"]';
const historyLink = '.m-notices a[href="#/notifications"]';
const group = host => '.m-notice-history[data-environment="' + host.id + '"]';
const card = host => '.m-inbox__card[data-environment="' + host.id + '"]';
const active = async host => (await host.admin.call('inbox.list', {})).items;
const route = phone => phone.evaluate(() => location.hash);

// 触摸工具会自动把目标滚入视野。额外确认常用入口无需滚动，也没有被浮层遮住。
async function reachable(phone, selector, minimum = 0) {
  await phone.visible(selector);
  await verifyWidth(phone);
  await until(() => phone.evaluate((s, size) => {
    const link = document.querySelector(s);
    if (!link) return false;
    const rect = link.getBoundingClientRect();
    return rect.width >= size && rect.height >= size && rect.top >= 0 && rect.bottom <= innerHeight &&
      link.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  }, selector, minimum), '首屏可点击 ' + selector);
}

// 校验来源和具体线程，标题相同、列表长度相同都不能代替对账。暂缓卡片可见时另核对当前计数。
async function expectInbox(phone, env, threads, total = threads.length) {
  await until(() => phone.evaluate((scope, expected, count) => {
    const entries = [...document.querySelectorAll('.m-inbox__thread')].map(el => el.hash.split('?')[0]).sort();
    return document.querySelector('.m-inbox-filter-env')?.value === scope &&
      document.querySelector('.m-chip__count')?.textContent === String(count) &&
      entries.length === expected.length && entries.every((path, i) => path === expected[i]);
  }, env, threads.map(id => '#/threads/' + id).sort(), total), '收件箱来源、线程和当前待办数量');
  await verifyWidth(phone);
}

async function checkSettings(phone, b) {
  await reachable(phone, hosts);
  await phone.click(hosts);
  await phone.visible('.m-inbox-hosts[open] .m-host-address input[type=url]');
  await phone.click(hosts);
  await phone.click(settings);
  await reachable(phone, rules);
  if (phone.locale === 'en') {
    const language = '.m-settings select:has(option[value="zh-CN"])';
    await phone.visible(language);
    await phone.evaluate(s => {
      const select = document.querySelector(s);
      select.value = 'en';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }, language);
    await phone.wait(() => document.querySelector('.m-settings a[href="#/settings?env=all"]')?.innerText.includes('All environments'),
      '英文多环境入口');
    await reachable(phone, rules);
  }
  await phone.click(rules);
  const inspect = '.m-rules__item a[href="#/settings?env=' + b.id + '"]';
  await phone.visible(inspect);
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-rules__item[data-access]').length), 2);
  await verifyWidth(phone);
  await phone.click(inspect);
  await phone.visible('.m-rules [data-current]');
  assert.equal(await route(phone), '#/settings?env=' + b.id);
  await phone.click('.m-settings--rules .m-jump-back');
  await phone.visible(rules);
  assert.equal(await route(phone), '#/settings');
  await phone.click(rules);
  await phone.click('.m-rules a[href="#/inbox?section=hosts"]');
  await phone.visible('.m-inbox-hosts[open] .m-host-address input[type=url]');
  await phone.wait(() => location.hash === '#/inbox' && document.activeElement?.matches('.m-inbox-hosts > summary'),
    '进入收件箱并展开管理环境，定位参数只消费一次');
  await reachable(phone, hosts);
  await phone.evaluate(() => history.back());
  await phone.visible(inspect);
  assert.equal(await route(phone), '#/settings?env=all');
  await phone.click(inbox);
  await phone.visible(hosts);
  assert.equal(await phone.evaluate(() => document.querySelector('.m-inbox-hosts').open), false);
}

async function checkHistory(phone, a, b) {
  const delivery = async host => (await host.admin.call('settings.get', {})).settings.notifications;
  const original = [await delivery(a), await delivery(b)];
  await reachable(phone, bell);
  assert.match(await phone.evaluate(s => document.querySelector(s).innerText, bell),
    phone.locale === 'en' ? /Alerts|Notifications/i : /通知/);
  await phone.click(bell);
  await phone.visible(group(a) + ' .m-notice-log__item');
  await phone.visible(group(b) + ' .m-notice-log__item');
  await reachable(phone, preferences);
  assert.equal(await phone.evaluate(() => !!document.querySelector('.m-notices [data-section="notices"]')), false);
  await phone.click(preferences);
  await phone.visible('.m-notices h2[data-section="notices"]');
  await reachable(phone, historyLink);
  assert.equal(await phone.evaluate(() => document.querySelector('.m-notices .m-form__hint bdi')?.textContent), new URL(a.url).host);
  assert.equal(await phone.evaluate(() => !!document.querySelector('.m-notice-history')), false);
  await phone.click('.m-notices .m-jump-back');
  await phone.visible(rules);
  assert.equal(await route(phone), '#/settings');
  // 可查看规则的配对设备从设置也能回到详情。只读和可答复角色都不能改主机规则。
  await reachable(phone, fromSettings);
  assert.equal(await phone.evaluate(() => !!document.querySelector('.m-settings [data-section="notices"]')), false,
    '设置目录不重复嵌入通知表单');
  await phone.click(fromSettings);
  await phone.visible('.m-notices h2[data-section="notices"]');
  assert.equal(await route(phone), '#/settings/notifications');
  assert.ok(await phone.evaluate(() => {
    const group = document.querySelector('.m-notices h2[data-section="notices"]').closest('section');
    const rules = group.querySelectorAll(':scope > .m-switch [role="switch"]');
    const kinds = group.querySelectorAll(':scope > .m-set-list [role="switch"]');
    return rules.length >= 3 && kinds.length > 0 && [...rules, ...kinds].every(control => control.disabled);
  }), '主机提醒、类型、隐私和免打扰规则禁用，设备自身的通知许可另算');
  await phone.click('.m-notices h2[data-section="notices"] + label.m-switch');
  await phone.evaluate(() => history.back());
  await reachable(phone, fromSettings);
  assert.equal(await route(phone), '#/settings');
  assert.deepEqual([await delivery(a), await delivery(b)], original, '查看和返回均不应修改任一环境的通知设置');
  await phone.click(bell);
  await phone.click(preferences);
  await phone.click(historyLink);
  await phone.visible(group(b));
  assert.equal(await route(phone), '#/notifications');
}

async function followQuestion(phone, host, item) {
  await phone.click(bell);
  await phone.click(group(host) + ' a.m-notice-log__item[href^="#/inbox?item=' + encodeURIComponent(item.id) + '&"]');
  const target = card(host) + '[data-target]';
  await phone.visible(target);
  await until(() => phone.evaluate((s, id, env) => {
    const params = new URLSearchParams(location.hash.split('?')[1]);
    return document.activeElement?.matches(s) && document.querySelectorAll('.m-inbox__card[data-target]').length === 1 &&
      params.get('item') === id && params.get('env') === env;
  }, target, item.id, host.id), '通知只定位来源环境的具体卡片');
}

async function checkReturns(phone, a, b, qa, qb, review) {
  const all = [qa.threadId, qb.threadId, review.threadId];
  const remote = [qb.threadId, review.threadId];
  for (const host of [a, b]) {
    const local = host === a;
    const rows = local ? [qa.threadId] : remote;
    const question = local ? qa : qb;
    const link = group(host) + ' .m-form__hint a';
    await phone.visible(link);
    assert.ok(await phone.evaluate(s => {
      const rects = document.querySelector(s).getClientRects();
      return rects.length === 1 && rects[0].height >= 32;
    }, link), '收件箱链接换行后仍是一个完整触区');
    await phone.click(link);
    await expectInbox(phone, host.id, rows);
    await followQuestion(phone, host, question);
    await expectInbox(phone, host.id, rows);
    assert.equal(await phone.evaluate(() => !!document.querySelector('.m-inbox > button')), false,
      '没有暂缓项时不显示收起按钮');
    await phone.click(card(host) + '[data-target] .m-inbox__thread');
    await phone.visible('.m-thread .m-request--question');
    assert.equal(await route(phone), '#/threads/' + question.threadId + '?env=' + host.id);
    const back = '.m-thread__mobile-back a[href="#/inbox?env=' + host.id + '"]';
    await reachable(phone, back);
    assert.match(await phone.evaluate(s => document.querySelector(s).ariaLabel, back), /返回此环境待办|this environment/i);
    await phone.click(back);
    await expectInbox(phone, host.id, rows);
    assert.equal(await route(phone), '#/inbox?env=' + host.id);
    await phone.click(bell);
    await phone.visible(group(b));
  }

  await phone.click(group(b) + ' a[href="#/review/' + review.threadId + '?env=' + b.id + '"]');
  await phone.wait(() => document.querySelector('.m-review__diff')?.textContent.includes('other-host'), '通知打开 B 的实际差异');
  await reachable(phone, '.m-inbox-source a', 44);
  await phone.click('.m-inbox-source a');
  await expectInbox(phone, '', all);

  await phone.evaluate(id => {
    const select = document.querySelector('select.m-inbox-filter-env');
    select.value = id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, b.id);
  await expectInbox(phone, b.id, remote);
  const thread = card(b) + ' .m-inbox__thread[href^="#/threads/' + qb.threadId + '"]';
  await phone.click(thread);
  await phone.visible('.m-thread .m-request--question');
  await phone.evaluate(() => history.back());
  await expectInbox(phone, b.id, remote);
  await phone.click(thread);
  await reachable(phone, '.m-inbox-source a', 44);
  await phone.click('.m-inbox-source a');
  await expectInbox(phone, '', all);

  // 无来源的常规线程仍使用线程列表，不受上一次筛选影响。
  await phone.click(card(a) + ' .m-inbox__thread');
  await phone.visible('.m-thread .m-request--question');
  await phone.click('.m-thread__mobile-back a[href="#/threads"]');
  await phone.wait(() => location.hash === '#/threads', '返回常规线程列表');
  await phone.click(inbox);
  await expectInbox(phone, '', all);
}

async function checkDeferred(phone, a, b, qa, qb, review, role) {
  const untilAt = Date.now() + 600_000;
  const defer = (host, item) => host.admin.call('inbox.snooze', { itemId: item.id, until: untilAt });
  await defer(a, qa);
  await defer(b, review);
  await followQuestion(phone, b, qb);
  await expectInbox(phone, b.id, [qb.threadId]);
  await phone.click(inbox);
  await expectInbox(phone, '', [qb.threadId]);
  assert.deepEqual([(await active(a)).length, (await active(b)).length], [0, 1]);

  // 暂缓的通知仍可打开，但不会展开同环境的另一条，更不会改变两台主机的待办。
  await followQuestion(phone, b, qb);
  if (role === 'responder') {
    await phone.click(card(b) + '[data-target] .m-snooze summary');
    await phone.click(card(b) + ' .m-snooze[open] .m-menu__item');
    await expectInbox(phone, b.id, []);
    assert.equal(await route(phone), '#/inbox?env=' + b.id);
  } else {
    await defer(b, qb);
  }
  await followQuestion(phone, b, qb);
  await expectInbox(phone, b.id, [qb.threadId], 0);
  await phone.evaluate(() => history.back());
  await phone.visible(group(b) + ' .m-notice-log__item');
  await phone.evaluate(() => history.forward());
  await phone.visible(card(b) + '[data-target]');
  await expectInbox(phone, b.id, [qb.threadId], 0);
  await phone.click(inbox);
  await expectInbox(phone, '', []);
  await phone.click('.m-inbox .m-empty button');
  await expectInbox(phone, '', [qa.threadId, qb.threadId, review.threadId]);
  await phone.click('.m-inbox > button');
  await expectInbox(phone, '', []);
  for (const host of [a, b]) {
    assert.deepEqual(await active(host), []);
    const queued = (await host.admin.call('inbox.list', { includeSnoozed: true })).items;
    const expected = host === a ? [qa.id] : [qb.id, review.id];
    assert.deepEqual(queued.map(row => row.id).sort(), expected.sort());
  }
}

async function scenario(a, b, width, role, locale) {
  await createThread(a, '同名提问', 'ask-question');
  await createThread(b, '同名提问', 'ask-question');
  const repo = makeRepo(b.directory, '返回流程');
  await createThread(b, '查看另一环境', '任务完成', repo);
  write(join(repo, 'src/a.js'), 'console.log("other-host")\n');
  const phone = { ...await a.browser.page(a.url + '/', true, { width, height: width === 320 ? 568 : 812 }), width, locale };
  await pairDevice(phone, a, '.m-join', role);
  await addHost(phone, b, role);
  const [qa] = await active(a);
  const items = await active(b);
  const qb = items.find(row => row.kind === 'question');
  const review = items.find(row => row.kind === 'review');
  assert.ok(qa && qb && review, '两台主机的问答和审查都已就绪');
  const pending = async host => (await host.admin.call('notification.list', { newestFirst: true })).records
    .filter(row => row.state === 'pending').map(row => row.id).sort();
  const before = [await pending(a), await pending(b)];
  await checkSettings(phone, b);
  await checkHistory(phone, a, b);
  await checkReturns(phone, a, b, qa, qb, review);
  assert.deepEqual([await pending(a), await pending(b)], before, '浏览和返回不代替标为已读');
  await checkDeferred(phone, a, b, qa, qb, review, role);
  return { width, role, locale, settings: true, notificationSettingsReturn: true, deliveryReadOnly: true,
    history: true, bothSources: true, review: true,
    browserBack: true, browserForward: true, scopedSnooze: true, serverReconciled: true };
}

const { values } = parseArgs({ options: { dist: { type: 'string' } } });
for (const [width, role, locale] of [[320, 'viewer', 'zh-CN'], [375, 'responder', 'en']]) {
  const result = await withMobileHost(values, host => withSecondHost(host, (a, b) => scenario(a, b, width, role, locale)));
  console.log(JSON.stringify(result));
}
