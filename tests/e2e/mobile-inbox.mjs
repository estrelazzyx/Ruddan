// FR-INS-03 / FR-INB-01、03、05、06。新环境首启、远程登录、同一环境下三个线程的跨端待办。
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { withMobileHost } from './mobile-host.mjs';

const route = page => page.evaluate(() => location.hash);
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const kinds = page => page.evaluate(() => Array.from(document.querySelectorAll('.m-inbox__card'), card => {
  if (card.querySelector('.m-request--approval')) return 'approval';
  if (card.querySelector('.m-request--question')) return 'question';
  if (card.querySelector('a[href^="#/review"]')) return 'review';
  return 'other';
}).sort());

async function verifyEntry(browser, admin, local, port) {
  assert.equal((await admin.call('onboarding.get', {})).automatic, true);
  const entry = await browser.page(local.url + '/');
  await entry.visible('.m-welcome__notices');
  assert.equal(await route(entry), '#/welcome');
  const desktop = await browser.page(local.url + '/#/inbox');
  await desktop.visible('.m-inbox');
  assert.equal(await route(desktop), '#/inbox');

  const phone = await browser.page('http://127.0.0.1:' + port + '/', true);
  const grant = await admin.call('env.pair.create', { role: 'responder' });
  await phone.fill('.m-join input[type=password]', grant.code);
  await phone.click('.m-join button[type=submit]:enabled');
  await phone.visible('.m-inbox');
  assert.equal(await route(phone), '#/inbox');
  assert.equal(await fits(phone), true);
  assert.equal((await admin.call('onboarding.get', {})).automatic, true, '配对不会代替本机完成首启');
  return { desktop, phone };
}

async function verifyInbox({ admin, directory, desktop, phone, browser, local, fake }) {
  const projectRoot = join(directory, '示例项目');
  mkdirSync(projectRoot);
  async function create(title, text, project = false) {
    const { thread } = await admin.call('thread.create', {
      title, driverId: 'fake', mode: 'supervised', command: [process.execPath],
      ...(project ? { projectRoot } : { cwd: directory }),
    });
    await admin.call('thread.send', { threadId: thread.id, clientMessageId: 'start-' + thread.id, text });
  }
  await create('线程一', 'ask-permission');
  await create('线程二', 'ask-question');
  await create('线程三', '回合已完成', true);
  const initial = ['approval', 'question', 'review'];
  for (const page of [desktop, phone]) {
    await page.wait(() => document.querySelectorAll('.m-inbox__card').length === 3, '三项待办出现');
    assert.deepEqual(await kinds(page), initial);
    assert.equal(await fits(page), true, '收件箱横向溢出');
  }
  // 打开了项目后，新打开的本机首页也应该直接看到收件箱。
  const existing = await browser.page(local.url + '/');
  await existing.visible('.m-inbox');
  assert.equal(await route(existing), '#/inbox');
  const start = performance.now();
  await phone.click('.m-request--approval .m-request__options button:first-child:enabled');
  await desktop.wait(() => document.querySelectorAll('.m-inbox__card').length === 2, '桌面更新审批');
  const approvalMs = Math.round(performance.now() - start);
  assert.ok(approvalMs <= 1000, '桌面审批同步超过一秒，实际 ' + approvalMs + ' ms');
  assert.deepEqual(await kinds(desktop), ['question', 'review']);
  await desktop.click('.m-request--question .m-request__options button:nth-child(2):enabled');
  await phone.wait(() => document.querySelectorAll('.m-inbox__card').length === 1, '手机更新提问');
  assert.deepEqual(await kinds(phone), ['review']);
  assert.deepEqual(fake.sessions.map(session => session.received.length), [2, 2, 1]);
  assert.equal(fake.sessions[0].received.at(-1).endsWith(':allow'), true);
  assert.equal(fake.sessions[1].received.at(-1).endsWith(':b'), true);
  return { environments: 1, threads: 3, initial, localFresh: 'welcome', explicitInbox: 'inbox',
    remoteFresh: 'inbox', localExisting: 'inbox', approvalMs, afterBoth: await kinds(phone), horizontalOverflow: false };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dist: { type: 'string' } } });
  const result = await withMobileHost({ dist: values.dist }, async host => {
    const pages = await verifyEntry(host.browser, host.admin, host.local, host.port);
    return verifyInbox({ ...host, ...pages });
  });
  console.log(JSON.stringify(result, null, 2));
}
