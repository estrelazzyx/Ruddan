// FR-INB-01、03、05、06。两个独立环境、三条线程，桌面和手机分别配对第二个环境。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createApp } from '../../apps/server/src/app.ts';
import { makeRepo, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { createLiveTransport } from '../../apps/web/src/lib/live-transport.ts';
import { until } from './chrome.mjs';
import { withMobileHost } from './mobile-host.mjs';

const card = id => `.m-inbox__card[data-environment="${id}"]`;
const devices = async host => (await host.admin.call('session.list', {})).devices.map(device => device.id);
const kinds = async host => (await host.admin.call('inbox.list', {})).items.map(item => item.kind).sort();

async function verifyWidth(page) {
  const [viewport, visible, content] = await page.evaluate(() =>
    [innerWidth, document.documentElement.clientWidth, document.documentElement.scrollWidth]);
  assert.equal(viewport, page.width, '页面撑宽了浏览器视口');
  assert.ok(content <= visible, `页面横向溢出，内容宽 ${content}，可见宽 ${visible}`);
}

// 在提示仍可见时检查真实点击位置，防止测试工具等到浮层消失后才点到导航。
export async function verifyReceipt(page, source) {
  await page.visible('.m-toast--success');
  const receipt = await page.evaluate(() => {
    const toast = document.querySelector('.m-toast--success');
    const links = [...document.querySelectorAll('.m-app__dock a')].filter(link => link.getClientRects().length);
    const reachable = links.filter(link => {
      const rect = link.getBoundingClientRect();
      return link.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    });
    return { text: toast.innerText, total: links.length, reachable: reachable.length };
  });
  assert.ok(receipt.text.includes(new URL(source.url).host), '多环境回执必须能辨认来源');
  assert.ok(receipt.total > 0);
  assert.equal(receipt.reachable, receipt.total, '手机回执不得遮挡底部导航');
}

// 管理区收起时状态仍在 DOM 中。只观察它，不展开管理区打断正在进行的操作。
const waitForHost = (page, id, ...states) => until(() => page.evaluate((env, allowed) =>
  Array.from(document.querySelectorAll('.m-host-state')).some(el =>
    el.dataset.environment === env && allowed.includes(el.dataset.state)), id, states), 'B 状态 ' + states.join('/'));

function trackReplies(host, onReply = () => {}) {
  const core = host.app.orchestrator;
  const execute = core.execute.bind(core);
  let count = 0;
  core.execute = command => {
    if (command.type === 'inbox.respond') { count++; onReply(); }
    return execute(command);
  };
  return () => count;
}

async function create(host, title, text, projectRoot) {
  const { thread } = await host.admin.call('thread.create', {
    title, mode: 'supervised', driverId: 'fake', command: [process.execPath],
    ...(projectRoot ? { projectRoot } : { cwd: host.directory }),
  });
  await host.admin.call('thread.send', { threadId: thread.id, clientMessageId: 'start-' + thread.id, text });
  return thread.id;
}

async function pair(page, host, form, role = 'responder') {
  const grant = await host.admin.call('env.pair.create', { role });
  await page.fill(form + ' input[type=password]', grant.code);
  await page.click(form + ' button[type=submit]:enabled');
}

async function addHost(page, b, role = 'responder') {
  await page.visible('.m-inbox .m-request--question');
  assert.ok(await page.evaluate(() => !!document.querySelector('.m-inbox-hosts > summary')),
    'A 已显示提问，但收件箱没有添加第二个环境的入口，无法汇总 B 的审批和审查');
  await page.click('.m-inbox-hosts > summary');
  await page.fill('.m-inbox-hosts input[type=url]', b.url);
  await page.click('.m-inbox-hosts .m-host-address button[type=submit]:enabled');
  await page.visible('.m-host-pair input[type=password]');
  await verifyWidth(page);
  await pair(page, b, '.m-inbox-hosts .m-host-pair', role);
  await page.wait(() => !document.querySelector('.m-inbox-hosts[open]') &&
    document.querySelectorAll('.m-inbox__card').length === 3, '配对后汇总三项待办');
}

async function verifyCards(page, expected) {
  const actual = await page.evaluate(() => Array.from(document.querySelectorAll('.m-inbox__card'), el => {
    const kind = el.querySelector('.m-request--approval') ? 'approval' : el.querySelector('.m-request--question')
      ? 'question' : el.querySelector('a[href^="#/review/"]') ? 'review' :
        el.classList.contains('m-inbox__card--failed') ? 'failed' : 'other';
    return kind + '@' + el.dataset.environment;
  }).sort());
  assert.deepEqual(actual, [...expected].sort());
  await verifyWidth(page);
}

async function filter(page, id, expected) {
  await page.evaluate(value => {
    const select = document.querySelector('select.m-inbox-filter-env');
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, id);
  await until(() => page.evaluate(n => document.querySelectorAll('.m-inbox__card').length === n, expected.length), '切换环境筛选');
  await verifyCards(page, expected);
}

// 不执行命令。让本用例的模拟驱动同时给出带空格和空参数的命令，以及两个文件名。
function approvalDetails(fake) {
  const start = fake.startSession.bind(fake);
  fake.startSession = (input, emit) => start(input, event => emit(event.type !== 'permission.request' ? event : {
    ...event, detail: { command: ['npm', 'test', '--', '--name', '中文 示例', ''], paths: ['src/示例 文件.ts', 'src/a.js'] },
  }));
}

async function verifyApproval(page) {
  const details = await page.evaluate(() => {
    const request = document.querySelector('.m-request--approval');
    return {
      command: request?.querySelector('.m-request__code code')?.textContent,
      files: [...request.querySelectorAll('.m-request__files code')].map(file => file.textContent),
    };
  });
  assert.deepEqual(details, { command: "npm test -- --name '中文 示例' ''", files: ['src/示例 文件.ts', 'src/a.js'] });
}

async function verifyContent(page, b, project) {
  const cards = await page.evaluate(() => [...document.querySelectorAll('.m-inbox__card')].map(row => ({
    kind: row.querySelector('.m-inbox__card-head > :first-child')?.innerText,
    waited: row.querySelector('.m-waited')?.innerText,
    title: row.querySelector('.m-inbox__thread')?.innerText,
    project: row.querySelector('.m-inbox__meta span:first-child')?.textContent,
    path: row.querySelector('.m-inbox__meta span:first-child')?.title,
    label: row.querySelector('.m-inbox__meta span:first-child')?.getAttribute('aria-label'),
    source: row.querySelector('.m-inbox__meta span:nth-child(3)')?.textContent,
    summary: row.querySelector('.m-request__summary,.m-inbox__summary')?.innerText,
  })));
  assert.deepEqual(cards.map(row => row.title), ['B 审批', 'A 提问', 'B 审查']);
  const primary = await page.evaluate(() => location.host);
  for (const [index, row] of cards.entries()) {
    assert.ok(row.kind && row.waited && row.project && row.summary, '待办应显示类型、等待时长、项目与摘要');
    assert.ok(row.source.endsWith(index === 1 ? primary : new URL(b.url).host), '卡片应注明对应主机');
  }
  assert.equal(cards[2].project, '示例项目');
  assert.equal(cards[2].path, realpathSync(project));
  assert.equal(cards[2].label, realpathSync(project));
  await verifyApproval(page);
}

async function capture(page, directory, stage) {
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  // 后台标签页暂停绘制。切换到目标设备并回到列表顶部，避免标题被手机顶栏挡住。
  await page.activate();
  await page.evaluate(async () => {
    for (let el = document.querySelector('.m-inbox'); el; el = el.parentElement) {
      if (el.scrollTop) el.scrollTo({ top: 0, behavior: 'instant' });
    }
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  writeFileSync(join(directory, page.width + '-' + stage + '.png'), await page.screenshot());
}

async function verifyDetails(page, b, approval, review, all) {
  const open = async path => {
    await page.click(card(b.id) + ` a[href="#/${path}?env=${b.id}"]`);
    await page.visible('.m-inbox-source a');
    assert.ok(await page.evaluate(host => document.querySelector('.m-inbox-source bdi').textContent.endsWith(host),
      new URL(b.url).host), '详情的来源应为 B');
  };
  const back = async () => {
    await verifyWidth(page);
    await page.click('.m-inbox-source a');
    await page.wait(() => location.hash === '#/inbox' && document.querySelectorAll('.m-inbox__card').length === 3,
      '从 B 返回全收件箱');
    await verifyCards(page, all);
  };
  await open('threads/' + approval);
  await page.wait(() => document.querySelector('.m-thread__title')?.textContent === 'B 审批' &&
    document.querySelector('.m-request--approval .m-request__summary')?.textContent === '运行 npm test', '读取 B 的审批线程');
  await verifyApproval(page);
  await back();
  await open('review/' + review);
  await page.wait(() => document.querySelector('.m-review > a')?.textContent.includes('B 审查') &&
    document.querySelector('.m-review__diff')?.textContent.includes('B-review-only'), '读取 B 的实际 Git 差异');
  await page.visible(`.m-review > a[href="#/threads/${review}?env=${b.id}"]`);
  await back();
}

async function scenario(a, b, screenshots) {
  assert.notEqual(a.id, b.id);
  approvalDetails(b.fake);
  const question = await create(a, 'A 提问', 'ask-question');
  const approval = await create(b, 'B 审批', 'ask-permission');
  const project = makeRepo(b.directory, '示例项目');
  const review = await create(b, 'B 审查', '回合已完成', project);
  write(join(project, 'src/a.js'), 'console.log("B-review-only")\n');
  await until(async () => (await kinds(a)).length === 1 && (await kinds(b)).length === 2, '两个环境各自生成待办');
  assert.deepEqual(await kinds(a), ['question']);
  assert.deepEqual(await kinds(b), ['approval', 'review']);

  const desktop = { ...await a.browser.page(a.local.url + '/'), width: 1280 };
  const phone = { ...await a.browser.page(a.url + '/', true), width: 375 };
  await pair(phone, a, '.m-join');
  const questions = ['question@' + a.id];
  const remote = ['approval@' + b.id, 'review@' + b.id];
  const all = [...questions, ...remote];
  await addHost(desktop, b);
  const first = await devices(b);
  assert.equal(first.length, 1);
  await addHost(phone, b);
  const paired = await devices(b);
  assert.equal(paired.length, 2);
  const deviceId = paired.find(id => !first.includes(id));
  assert.ok(deviceId && paired.includes(first[0]));
  assert.equal((await devices(a)).length, 1);
  for (const page of [desktop, phone]) {
    assert.equal(await page.evaluate(() => location.hash), '#/inbox', '从根地址进入收件箱');
    await verifyCards(page, all);
    await verifyContent(page, b, project);
    await capture(page, screenshots, 'before');
    await verifyDetails(page, b, approval, review, all);
    await filter(page, a.id, questions);
    await filter(page, b.id, remote);
    await filter(page, '', all);
    // 刷新时新文档可能尚无根元素。先确认页面已更换并读完，再检查恢复的列表。
    const before = await page.evaluate(() => { location.reload(); return performance.timeOrigin; });
    await until(() => page.evaluate(previous => performance.timeOrigin !== previous && document.readyState === 'complete' &&
      document.querySelectorAll('.m-inbox__card').length === 3, before), '刷新后恢复两个环境');
    await verifyCards(page, all);
  }
  assert.equal((await devices(b)).length, 2, '刷新不应重新配对');

  const repliesA = trackReplies(a);
  const elapsed = {};
  const mark = key => { elapsed[key] ??= Math.ceil(performance.now() - start); };
  const repliesB = trackReplies(b, () => mark('hostReceivedMs'));
  const stop = b.admin.subscribe(event => {
    if (event.type === 'inbox.changed' && event.removed.length) mark('hostChangeObservedMs');
  });
  const start = performance.now();
  await phone.click(card(b.id) + ' .m-request--approval .m-request__options button:first-child:enabled');
  mark('touchCompleteMs');
  await desktop.wait(() => document.querySelectorAll('.m-inbox__card').length === 2 &&
    !document.querySelector('.m-request--approval'), '桌面同步 B 审批');
  const approvalMs = Math.ceil(performance.now() - start);
  stop();
  assert.ok(approvalMs <= 1000, '桌面同步 B 审批超过一秒，实际 ' + approvalMs + ' ms ' + JSON.stringify(elapsed));
  await phone.wait(() => document.querySelectorAll('.m-inbox__card').length === 2, '手机移除 B 审批');
  await verifyReceipt(phone, b);
  assert.equal(await phone.evaluate(() => document.querySelector('.m-toast--success .m-toast__title')?.innerText),
    '已提交审批答复。', '未声明选项语义的审批不应猜测执行结果或显示成提问答复');
  const remaining = [...questions, 'review@' + b.id];
  for (const page of [desktop, phone]) {
    await verifyCards(page, remaining);
    await capture(page, screenshots, 'after');
  }
  assert.deepEqual([repliesA(), repliesB()], [0, 1], '只有 B 应收到一次审批请求');
  assert.deepEqual(a.fake.sessions[0].received, ['write:ask-question']);
  assert.deepEqual(b.fake.sessions[0].received, ['write:ask-permission', 'respond:req-1-1:allow']);
  assert.deepEqual(await kinds(a), ['question']);
  assert.deepEqual(await kinds(b), ['review']);

  // 只停 B 的远程网关，A 的待办和草稿不受影响。恢复后无需再次配对。
  const answer = card(a.id) + ' .m-request--question .m-request__options button:nth-child(2):enabled';
  const input = card(a.id) + ' .m-request--question .m-request__feedback input';
  await phone.fill(input + ':enabled', '只给 A 的草稿');
  await b.app.remote.close();
  for (const page of [desktop, phone]) {
    await waitForHost(page, b.id, 'offline', 'connecting');
    await page.visible(answer);
    await verifyCards(page, remaining);
  }
  await b.app.remote.listen();
  for (const page of [desktop, phone]) {
    await waitForHost(page, b.id, 'online');
    await page.visible(card(b.id) + ' a[href^="#/review/"]');
    await verifyCards(page, remaining);
  }
  await b.admin.call('session.revokeDevice', { deviceId });
  await waitForHost(phone, b.id, 'revoked');
  await verifyCards(phone, questions);
  await verifyCards(desktop, remaining);
  assert.equal(await phone.evaluate(s => document.querySelector(s)?.value, input), '只给 A 的草稿');
  // 已撤销的 B 链接即使碰巧对应 A 的有效线程 ID，也不能回退到 A 显示同名线程。
  await phone.evaluate((id, env) => { location.hash = '/threads/' + id + '?env=' + env; }, question, b.id);
  const back = '.m-page > [role=status] + a[href="#/inbox"]';
  await phone.visible(back);
  assert.equal(await phone.evaluate(() => !!document.querySelector('.m-thread__title,.m-request--question')), false);
  await phone.click(back);
  await phone.visible(answer);
  await phone.click(answer);
  await desktop.wait(() => document.querySelectorAll('.m-inbox__card').length === 1, '撤销 B 后仍能处理 A');
  await verifyCards(desktop, ['review@' + b.id]);
  assert.deepEqual([repliesA(), repliesB()], [1, 1], '重连不重发审批，A 的答复只应交给 A');
  assert.deepEqual(a.fake.sessions[0].received, ['write:ask-question', 'respond:req-1-1:b']);
  assert.deepEqual(b.fake.sessions.map(s => s.received.length), [2, 1]);
  // 两个来源都可用时，地址里重复指定环境也不能打开排在前面的那个。
  for (const path of ['threads/' + question + '?env=' + a.id + '&env=' + b.id,
    'review/' + review + '?env=' + b.id + '&env=' + a.id]) {
    await desktop.evaluate(to => { location.hash = '/' + to; }, path);
    await desktop.visible('[data-target-unavailable] a[href="#/inbox"]');
    assert.equal(await desktop.evaluate(() => !!document.querySelector('.m-thread__title,.m-review__diff,.m-request--question')), false);
    await desktop.click('[data-target-unavailable] a');
    await desktop.visible(card(b.id));
  }
  await desktop.evaluate(() => { location.hash = '/inbox?item='; });
  await desktop.visible('.m-inbox-unavailable');
  assert.equal(await desktop.evaluate(() => !!document.querySelector('.m-inbox__card')), false);
  return { environments: 2, threads: 3, initial: ['approval', 'question', 'review'], approvalMs, elapsed,
    verifiedThreadAndDiff: true, approvalDetails: true, cardMetadata: true, filtered: true, restored: true, recovered: true,
    revokedOnlyOnPhone: true, sourceIsolated: true, ambiguousLinksBlocked: true, horizontalOverflow: false };
}

// 两个同源标签共用浏览器保存的配对。上一条用例另用两个来源，代表两台独立设备。
async function boundaries(a, b) {
  const projectA = makeRepo(a.directory, 'project-a');
  const projectB = makeRepo(b.directory, 'project-b');
  await create(a, 'A 提问', 'ask-question', projectA);
  await create(b, 'B 审批', 'ask-permission');
  await create(b, 'B 审查', '回合已完成', projectB);
  await until(async () => (await kinds(a)).length === 1 && (await kinds(b)).length === 2, '双主机准备');
  const repliesA = trackReplies(a);
  const repliesB = trackReplies(b);
  const open = async () => ({ ...await a.browser.page(a.url + '/#/inbox', true), width: 375 });
  const phone = await open();
  // 仅让测试标签快两分钟，在设备握手允许的时差内。另一个标签与主机时钟不变。
  await phone.visible('.m-join');
  await phone.evaluate(() => {
    const realNow = Date.now;
    Date.now = () => realNow() + 120_000;
  });
  await pair(phone, a, '.m-join');
  await phone.visible('.m-inbox .m-request--question');
  const other = await open();
  await other.visible('.m-inbox .m-request--question');
  const aAnswer = card(a.id) + ' .m-request__options button:nth-child(2)';
  const bApprove = card(b.id) + ' .m-request__options button:first-child';
  const all = ['question@' + a.id, 'approval@' + b.id, 'review@' + b.id];
  await addHost(phone, b, 'viewer');
  for (const page of [phone, other]) {
    await page.wait(() => document.querySelectorAll('.m-inbox__card').length === 3, '同源同步只读环境');
    await verifyCards(page, all);
    await page.visible(aAnswer + ':enabled');
    assert.equal(await page.evaluate(s => Array.from(document.querySelectorAll(s)).some(el =>
      el.querySelector('button, input, .m-snooze')), card(b.id)), false, '只读 B 不得继承 A 的写权限');
  }
  assert.equal((await devices(b)).length, 1);
  await phone.click('.m-inbox-hosts > summary');
  await phone.fill('.m-host-address input[type=url]', b.url);
  await phone.click('.m-host-address button[type=submit]:enabled');
  await phone.visible('.m-inbox-hosts .m-form__error');
  assert.equal(await phone.evaluate(() => !!document.querySelector('.m-host-pair')), false);
  const remove = `.m-host-state[data-environment="${b.id}"] > button`;
  await phone.click(remove);
  await phone.click('.m-host-confirm button:last-child');
  await verifyCards(phone, all);
  await phone.click(remove);
  await phone.click('.m-host-confirm button:first-of-type');
  for (const page of [phone, other]) {
    await page.wait(() => document.querySelectorAll('.m-inbox__card').length === 1, '两页同步移除 B');
    await verifyCards(page, ['question@' + a.id]);
  }
  await phone.click('.m-inbox-hosts > summary');
  assert.equal((await devices(b)).length, 1, '忘记连接不应吊销主机上的设备');
  await addHost(phone, b);
  await other.visible(bApprove + ':enabled');
  assert.equal((await devices(b)).length, 2, '第二个标签不应额外配对');
  await other.evaluate(value => {
    const select = document.querySelector('.m-inbox-filter-project');
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, realpathSync(projectB));
  await other.wait(() => document.querySelectorAll('.m-inbox__card').length === 1, '按 B 项目筛选');
  await verifyCards(other, ['review@' + b.id]);
  await filter(other, '', all);
  const review = card(b.id) + '.m-inbox__card--review';
  await phone.click(review + ' .m-snooze summary');
  const start = Date.now();
  await phone.click(review + ' .m-menu__item:first-child');
  await other.wait(() => !document.querySelector('.m-inbox__card--review'), '另一端同步稍后处理');
  const snoozed = (await b.admin.call('inbox.list', { includeSnoozed: true })).items.find(item => item.kind === 'review');
  const base = snoozed.snoozedUntil - 15 * 60_000;
  assert.ok(base >= start - 2000 && base <= Date.now() + 2000, '主机应按 15 分钟收起，实际相差 ' + (base - start) + ' ms');
  assert.deepEqual(await kinds(b), ['approval']);
  assert.deepEqual(await kinds(a), ['question']);
  await other.click('.m-inbox > button');
  // B 只修改已收起事项的时间，首屏数量和可见条目都没有改变。
  const reminder = review + ' .m-inbox__meta span:last-child';
  await other.visible(reminder);
  const before = await other.evaluate(s => document.querySelector(s).textContent, reminder);
  assert.ok(before.includes('稍后处理至'));
  await b.admin.call('inbox.snooze', { itemId: snoozed.id, until: snoozed.snoozedUntil + 10 * 60_000 });
  await until(() => other.evaluate((s, old) => {
    const current = document.querySelector(s)?.textContent;
    return current?.includes('稍后处理至') && current !== old;
  }, reminder, before), '另一端展开的稍后处理列表同步改期');
  assert.equal(await phone.evaluate(s => !!document.querySelector(s), review), false, '改期不能使收起的待办提前出现');
  await other.click(review + ' .m-inbox__card-head button');
  await phone.visible(review);
  assert.deepEqual(await kinds(b), ['approval', 'review']);
  // 主机还剩一分钟的待办，不能因手机时间较快而提前显示。
  await b.admin.call('inbox.snooze', { itemId: snoozed.id, until: Date.now() + 60_000 });
  await phone.wait(() => !document.querySelector('.m-inbox__card--review'), '以主机为准收起即将恢复的待办');
  await b.admin.call('inbox.unsnooze', { itemId: snoozed.id });
  await phone.visible(review);
  const deadline = Date.now() + 2000;
  await b.admin.call('inbox.snooze', { itemId: snoozed.id, until: deadline });
  await phone.wait(() => !document.querySelector('.m-inbox__card--review'), '收起短时待办');
  await phone.wait(() => !!document.querySelector('.m-inbox__card--review'), '到期后无需刷新即可恢复待办', 4000);
  const expiryDelayMs = Date.now() - deadline;
  assert.ok(expiryDelayMs >= -100 && expiryDelayMs < 1500, '到期显示与主机相差 ' + expiryDelayMs + ' ms');
  assert.deepEqual(await kinds(b), ['approval', 'review']);
  await b.app.remote.close();
  await waitForHost(phone, b.id, 'offline');
  await phone.visible(bApprove + ':disabled');
  // 同一已配对标签页切走后应保留 B 最后一次列表，不能把这份内容共享给下面的新标签页。
  await waitForHost(other, b.id, 'offline');
  await other.evaluate(() => { location.hash = '/settings'; });
  await other.wait(() => !document.querySelector('.m-inbox'), '离开收件箱');
  await other.evaluate(() => { location.hash = '/inbox'; });
  await other.visible(aAnswer + ':enabled');
  await waitForHost(other, b.id, 'offline');
  await verifyCards(other, all);
  await other.visible(bApprove + ':disabled');
  assert.ok(await other.evaluate(() => document.querySelector('.m-host-notice')?.innerText.includes('仅显示上次同步的待办')));
  // 本机仍在运行。离线期间移除一条、增加一条，总数不变，避免仅按数量判断已同步。
  const oldReview = (await b.admin.call('inbox.list', {})).items.find(item => item.kind === 'review');
  await b.admin.call('inbox.dismiss', { itemId: oldReview.id });
  await create(b, 'B 离线期间失败', 'fail');
  await until(async () => (await kinds(b)).includes('failed'), 'B 离线期间生成失败待办');
  assert.deepEqual(await kinds(b), ['approval', 'failed']);
  await verifyCards(phone, all);
  const cold = await open();
  await cold.visible(aAnswer + ':enabled');
  await verifyCards(cold, ['question@' + a.id]);
  await cold.click(aAnswer);
  await phone.wait(() => !document.querySelector('.m-request--question'), 'B 离线时 A 可答复');
  assert.deepEqual([repliesA(), repliesB()], [1, 0]);
  await cold.wait(() => !document.querySelector('.m-inbox__card, .m-inbox .m-skeleton, .m-inbox .m-error') &&
    !!document.querySelector('.m-inbox .m-host-notice'), '无待办的 A 不能因 B 离线而一直加载');
  await waitForHost(cold, b.id, 'offline');
  assert.ok(await cold.evaluate(() => document.querySelector('.m-host-notice')?.innerText.includes('重连后同步待办')),
    '新标签没有上次列表，不能显示已同步的提示');
  await verifyCards(cold, []);
  await b.app.remote.listen();
  for (const page of [phone, other, cold]) {
    await page.visible(bApprove + ':enabled');
    await page.wait(() => document.querySelector('.m-inbox__card--failed .m-inbox__thread')?.textContent === 'B 离线期间失败' &&
      !document.querySelector('.m-inbox__card--review'), '重连后替换离线期间变化的待办');
    await verifyCards(page, ['approval@' + b.id, 'failed@' + b.id]);
  }
  await a.app.remote.close();
  await waitForHost(phone, a.id, 'offline');
  await phone.click(bApprove + ':enabled');
  await other.wait(() => !document.querySelector('.m-request--approval'), 'A 离线时 B 可答复');
  await verifyCards(other, ['failed@' + b.id]);
  assert.deepEqual([repliesA(), repliesB()], [1, 1]);
  assert.deepEqual(await kinds(b), ['failed']);
  await phone.click(card(b.id) + '.m-inbox__card--failed .m-inbox__actions button:enabled');
  await other.wait(() => !document.querySelector('.m-inbox__card'), 'A 离线时 B 可标记失败项已处理');
  assert.deepEqual(await kinds(b), []);
  return { sharedTabs: true, viewerIsolated: true, duplicatePrevented: true, removeAndRePair: true,
    projectFilter: true, snooze: true, clockOffsetMs: 120_000, expiryDelayMs, coldStartWithoutB: true, aOffline: true, bOffline: true,
    rescheduledWhileHidden: true, offlineLinkedAfterReturn: true, sameCountReconciled: true, failureDismissed: true };
}

async function run(a, check = scenario, extraAdapters = []) {
  const url = 'http://127.0.0.1:' + a.port;
  const directory = join(a.directory, 'B');
  const fake = new FakeAdapter();
  // 让系统选择临时端口，B 停启网关时需要沿用这个地址。
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const remotePort = socket.address().port;
  let app, admin;
  try {
    app = createApp({ dataDir: join(directory, 'db'), knownBinaries: [], idleReclaim: false,
      remoteBind: '127.0.0.1', remotePort, remoteOrigins: [a.local.url, url], adapters: new Map([['fake', fake], ...extraAdapters]) });
    const local = await app.listen(0);
    admin = createLiveTransport({ url: local.url.replace('http:', 'ws:') + '/rpc' });
    await new Promise(resolve => socket.close(resolve));
    const remote = await app.remote.listen();
    return await check({ ...a, url, id: a.app.getStatus().environmentId },
      { app, fake, admin, directory, url: remote.url, id: app.getStatus().environmentId });
  } finally {
    if (socket.listening) socket.close();
    admin?.dispose();
    await app?.close();
  }
}

// 通知与收件箱共用同一套双网关、配对和模拟线程。
export { run as withSecondHost, create as createThread, pair as pairDevice, addHost, waitForHost, verifyWidth };

if (import.meta.main) {
  const { values } = parseArgs({ options: { dist: { type: 'string' }, extended: { type: 'boolean' }, screenshots: { type: 'string' } } });
  const options = { dist: values.dist };
  const result = await withMobileHost(options, a => run(a, (left, right) => scenario(left, right, values.screenshots)));
  if (values.extended) result.boundaries = await withMobileHost(options, a => run(a, boundaries));
  console.log(JSON.stringify(result, null, 2));
}
