// FR-RMT-01。手机上“工具”承载原“更多”入口。每个入口从底栏实点，不用直接跳转替代。
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { withMobileHost } from './mobile-host.mjs';
import { addHost, createThread, pairDevice, verifyWidth, withSecondHost } from './cross-environment-inbox.mjs';
import { until } from './chrome.mjs';

const trigger = '.m-app__dock .m-tools-trigger';
const menu = 'dialog.m-tools[open]';
const home = '.m-app__dock a[href="#/inbox"]';
const settings = '.m-app__dock a[href="#/settings"]';
const chats = '.m-app__dock a[href="#/threads"]';
const bell = '.m-app__top a[href="#/notifications"]';
const hosts = '#/inbox?section=hosts';
const expanded = '.m-inbox-hosts[open] .m-host-address input[type=url]';
const destinations = [
  ['#/review', '.m-queue h1'],
  ['#/worktrees', '.m-wt h1'],
  ['#/diagnostics', '.m-diag h1'],
  [hosts, expanded],
];
const item = hash => menu + ' a[href="' + hash + '"]';
const route = p => p.evaluate(() => location.hash);

async function firstScreen(p, selectors, minSize) {
  await verifyWidth(p);
  // click 会主动滚入视野，所以先检测未经滚动时的可见文字、点击区域和实际命中点。
  await until(() => p.evaluate((list, min) => list.every(selector => {
    const el = document.querySelector(selector);
    if (!el || !el.innerText.trim()) return false;
    const box = el.getBoundingClientRect();
    return box.width >= min && box.height >= min && box.top >= 0 && box.left >= 0 &&
      box.bottom <= innerHeight && box.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1 &&
      el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  }), selectors, minSize), '首屏可见、文字完整、点击中心未被遮挡 ' + selectors.join('、'));
}

async function open(p) {
  await p.click(trigger);
  await p.visible(menu);
  await p.wait(() => document.querySelector('.m-tools-trigger')?.ariaExpanded === 'true' &&
    document.querySelector('dialog.m-tools[open]')?.contains(document.activeElement), '工具接收焦点');
}
async function closed(p, hash) {
  await until(() => p.evaluate(expected => !document.querySelector('dialog[open]') &&
    document.activeElement?.matches('.m-tools-trigger') && location.hash === expected &&
    document.querySelector('.m-tools-trigger')?.ariaExpanded === 'false', hash), '关闭工具并保留原页和焦点 ' + hash);
}
async function back(p, hash) {
  await p.evaluate(() => history.back());
  await until(() => p.evaluate(expected => location.hash === expected && !document.querySelector('dialog[open]'), hash),
    '后退一次回到 ' + hash);
}
async function visit(p, hash, selector, from = '#/inbox') {
  await open(p);
  await p.click(item(hash));
  await p.visible(selector);
  await p.wait(() => !document.querySelector('dialog[open]'), '选择后关闭工具');
  if (hash === hosts) {
    await until(() => p.evaluate(expected => location.hash === expected &&
      document.activeElement?.matches('.m-inbox-hosts summary'), from),
      '管理环境一次展开并接收焦点');
  } else {
    assert.equal(await route(p), hash);
  }
  await verifyWidth(p);
}

async function checkDismissal(p) {
  await p.click(settings);
  await p.visible('.m-settings h1');
  await open(p);
  await firstScreen(p, destinations.map(([hash]) => item(hash)), 44);
  const entries = await p.evaluate(() => Array.from(document.querySelectorAll('.m-tools[open] a'), a => a.hash));
  assert.deepEqual(entries, destinations.map(([hash]) => hash));
  await p.click(menu + ' .m-dialog__header button');
  await closed(p, '#/settings');
  await open(p);
  await p.tap(p.width / 2, 6);
  await closed(p, '#/settings');
  await open(p);
  await p.press('Escape');
  await closed(p, '#/settings');
  await open(p);
  await p.evaluate(() => history.back());
  await closed(p, '#/settings');
  await p.evaluate(() => history.forward());
  await p.visible(menu);
  await p.evaluate(() => history.back());
  await closed(p, '#/settings');
  // 关闭菜单不应积累重复历史，第二次后退按正常路径返回首页。
  await back(p, '#/inbox');
  await p.visible('.m-inbox');
  // 原生 cancel 与 close 分两次到达。工具刚消失就后退，必须直接回到原页面。
  await visit(p, '#/review', '.m-queue h1');
  await open(p);
  await p.press('Escape');
  await p.wait(() => !document.querySelector('.m-tools[open]'), 'Esc 收起工具');
  await back(p, '#/inbox');
  await p.visible('.m-inbox');
}

async function searchHosts(p, term) {
  const commands = destinations.map(([hash]) => hash === hosts ? 'inbox:hosts' : 'go:' + hash.slice(1));
  await p.click('.m-app__palette');
  await p.fill('.m-palette [role=combobox]', term);
  await until(() => p.evaluate(ids => ids.every(id =>
    document.querySelector('.m-palette [data-command="' + id + '"]')), commands), '从 ' + term + ' 找到全部工具');
  await p.click('.m-palette [data-command="inbox:hosts"]');
  await p.visible(expanded);
  await p.wait(() => !document.querySelector('dialog[open]') && !location.hash.includes('section=') &&
    document.activeElement.matches('.m-inbox-hosts summary'), '搜索结果定位到管理环境');
}

async function checkDestinations(p) {
  // 从对话列表出发，避免后退只是碰巧到了默认首页。
  await p.click(chats);
  await p.wait(() => location.hash === '#/threads', '底栏对话');
  for (const [hash, selector] of destinations) {
    await visit(p, hash, selector);
    await open(p);
    await p.visible(item(hash) + '[aria-current="page"]');
    await p.click(item(hash));
    await p.wait(() => !document.querySelector('dialog[open]'), '重选当前项退出工具');
    await p.visible(selector);
    await back(p, '#/threads');
  }
  await p.click(bell);
  await p.visible('.m-notices h1');
  assert.equal(await route(p), '#/notifications');
  await p.click(home);
  await p.visible('.m-inbox');
}

async function checkHostReturn(p, editor, locale) {
  const folded = () => p.wait(() => location.hash === '#/inbox' &&
    !!document.querySelector('.m-inbox-hosts:not([open])'), '管理环境收起且仍在首页');
  if (editor) await p.fill(editor, '查看工作树之前的草稿');
  // 旧名、新名都能直达同一管理区，重复搜索后只需要返回一次。
  for (const term of locale === 'en' ? ['Tools', 'More'] : ['工具', '更多']) await searchHosts(p, term);
  await p.evaluate(() => history.back());
  await folded();
  await visit(p, hosts, expanded);
  await p.evaluate(() => history.back());
  await folded();
  await p.evaluate(() => history.forward());
  await p.visible(expanded);
  await p.click(home);
  await folded();
  await visit(p, hosts, expanded);
  await p.click('.m-inbox-hosts summary');
  await folded();
  if (editor) {
    await p.visible(editor);
    assert.equal(await p.evaluate(s => document.querySelector(s).value, editor), '查看工作树之前的草稿');
  }
}

async function checkScopedReturn(p, other) {
  await createThread(other, 'B 的问题一', 'ask-question');
  await createThread(other, 'B 的问题二', 'ask-question');
  await addHost(p, other, 'viewer');
  const expectB = () => until(() => p.evaluate(id => {
    const rows = [...document.querySelectorAll('.m-inbox__card')];
    return document.querySelector('.m-inbox-filter-env')?.value === id &&
      rows.length === 2 && rows.every(row => row.dataset.environment === id);
  }, other.id), '展开或收起管理区不能切换待办来源');
  await p.evaluate(id => {
    const select = document.querySelector('.m-inbox-filter-env');
    select.value = id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, other.id);
  await expectB();
  const source = '#/inbox?env=' + other.id;
  await visit(p, hosts, expanded, source);
  await expectB();
  await p.click('.m-inbox-hosts summary');
  await p.wait(() => !document.querySelector('.m-inbox-hosts[open]'), '收起管理区');
  await expectB();
  await searchHosts(p, 'More');
  await expectB();
  await p.evaluate(() => history.back());
  await p.wait(() => !document.querySelector('.m-inbox-hosts[open]'), '从搜索直达管理区后退回 B');
  await expectB();
  await visit(p, hosts, expanded, source);
  await p.click(home);
  await p.wait(() => !document.querySelector('.m-inbox-hosts[open]') &&
    document.querySelectorAll('.m-inbox__card').length === 3, '主动点首页恢复全部环境');
}

const shortSizes = [[568, 320], [320, 480], [667, 375], [812, 375]];
async function shortScreens(host) {
  for (const [width, height] of shortSizes) {
    const p = { ...await host.browser.page(host.local.url + '/#/inbox', true, { width, height }), width };
    await p.visible('.m-start textarea');
    // 超过 639px 会切换到侧栏。用有上一页的设置场景确认后退不会越过菜单。
    await p.click(settings);
    await p.visible('.m-settings h1');
    await open(p);
    await firstScreen(p, destinations.map(([hash]) => item(hash)), 44);
    assert.ok(await p.evaluate(() => {
      const body = document.querySelector('.m-tools[open] .m-dialog__body');
      return body.scrollHeight <= body.clientHeight + 1;
    }), '小屏和横屏不需要滚动查找最后的管理环境入口');
    assert.ok(await p.evaluate(() => {
      const box = document.querySelector('.m-tools[open] .m-dialog__header button').getBoundingClientRect();
      return box.width >= 44 && box.height >= 44;
    }), '触摸屏关闭按钮至少 44 × 44');
    await p.evaluate(() => history.back());
    await closed(p, '#/settings');
    await open(p);
    await p.click(item(hosts));
    await p.visible(expanded);
    await back(p, '#/settings');
    await p.visible('.m-settings h1');
  }
}

async function scenario(host, width, role, locale, other) {
  const local = role === 'local';
  if (!local) await createThread(host, '手机待办', 'ask-question');
  const original = async () => (await host.admin.call('inbox.list', {})).items.map(row => row.id);
  const before = await original();
  const url = local ? host.local.url : 'http://127.0.0.1:' + host.port;
  const p = { ...await host.browser.page(url + '/#/inbox', true, { width, height: width === 320 ? 568 : 812 }), width };
  if (!local) await pairDevice(p, host, '.m-join', role);
  const editor = local ? '.m-start textarea' : null;
  const loaded = editor || '.m-inbox__card .m-request--question';
  await p.visible(loaded);
  if (locale === 'en') {
    await p.click(settings);
    const language = '.m-settings select:has(option[value="en"])';
    await p.visible(language);
    await p.evaluate(s => {
      const select = document.querySelector(s);
      select.value = 'en';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }, language);
    await p.wait(() => document.querySelector('.m-tools-trigger')?.innerText === 'Tools', '英文工具入口');
    await p.click(home);
    await p.visible(loaded);
  }
  await firstScreen(p, [home, chats, trigger, settings], 44);
  await firstScreen(p, [bell], 38);
  if (local) {
    assert.equal(await p.evaluate(() => document.querySelector('.m-inbox-hosts summary').getClientRects().length), 0,
      '单机空首页通过工具管理环境');
  } else {
    assert.equal(await p.evaluate(() => !!document.querySelector('.m-inbox-compose')), role !== 'viewer');
  }
  await checkDismissal(p);
  await checkDestinations(p);
  await checkHostReturn(p, editor, locale);
  if (other) await checkScopedReturn(p, other);
  if (local) await shortScreens(host);
  assert.deepEqual(await original(), before, '浏览工具和返回不处理待办');
  return { width, role, locale, tools: destinations.length, commonControls: 5, dismissals: 4,
    backAndForward: true, hostReturns: true, searchReturns: true, queueUnchanged: true,
    ...(other && { scopedReturn: true }), ...(local && { shortScreens: shortSizes.map(size => size.join('x')) }) };
}

const { values } = parseArgs({ options: { dist: { type: 'string' } } });
for (const [width, role, locale] of [[320, 'local', 'zh-CN'], [375, 'viewer', 'en'], [320, 'responder', 'zh-CN']]) {
  const result = await withMobileHost(values, host => role === 'viewer'
    ? withSecondHost(host, (a, b) => scenario(a, width, role, locale, b))
    : scenario(host, width, role, locale));
  console.log(JSON.stringify(result));
}
