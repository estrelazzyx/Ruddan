// FR-ORG-15、FR-RMT-16。两个临时回环主机，实际配对、断开网关与重连，使用脚本化驱动。
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { withMobileHost } from './mobile-host.mjs';
import { pairDevice, waitForHost, withSecondHost, verifyWidth } from './cross-environment-inbox.mjs';
import { until } from './chrome.mjs';

const { values } = parseArgs({ options: { dist: { type: 'string' }, screenshots: { type: 'string' } } });
const create = '[data-dispatch-create]';
const queued = '[data-dispatch-item="queued"]';
const sent = '[data-dispatch-item="sent"]';
const host = ' [data-dispatch-host]';
const draft = '[data-dispatch-prompt]';
const text = '只检查这台电脑上的项目，保留换行。\n不要发布 🧭';
const onlineTask = '在原主机确认并提交';
const liveTask = '核对在线直接创建的目标';
const cancelledTask = '确认取消或撤销后不会提交';
const steps = [];
const received = adapter => adapter.sessions.flatMap(item => item.received);

async function snapshot(p, name) {
  await verifyWidth(p);
  if (p.width < 640) {
    const short = await p.evaluate(() => [...document.querySelectorAll('.m-dispatch :is(button,select,a)')]
      .filter(el => el.getClientRects().length && el.getBoundingClientRect().height < 43.9).map(el => el.localName));
    assert.deepEqual(short, [], '手机触控高度至少 44 像素');
  }
  const bad = await p.evaluate(() => [...document.querySelectorAll(
    '.m-dispatch,.m-dispatch fieldset,.m-dispatch__box,.m-dispatch button,.m-dispatch__review')]
    .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.className));
  assert.deepEqual(bad, []);
  if (values.screenshots) {
    mkdirSync(values.screenshots, { recursive: true });
    writeFileSync(join(values.screenshots, name + '.png'), await p.screenshot());
  }
  steps.push(name);
  console.log(JSON.stringify({ name, width: p.width }));
}

async function center(p, selector) {
  await p.visible(selector);
  await p.evaluate(async s => {
    document.querySelector(s).scrollIntoView({ block: 'center', behavior: 'instant' });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, selector);
}

async function select(p, selector, id = null) {
  await until(() => p.evaluate((s, value) => {
    const el = document.querySelector(s);
    const option = el && [...el.options].find(o => value === null ? !!o.value : o.value === value);
    if (!option || el.matches(':disabled')) return false;
    el.value = option.value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, selector, id), '选择 ' + selector);
}

async function choose(p, scope, project) {
  await select(p, scope + ' [data-dispatch-project]', project.id);
  await select(p, scope + ' [data-dispatch-agent]');
}

async function add(p, target, role) {
  await p.visible('.m-inbox-hosts > summary');
  if (!await p.evaluate(() => document.querySelector('.m-inbox-hosts').open)) await p.click('.m-inbox-hosts > summary');
  await p.fill('.m-inbox-hosts input[type=url]', target.url);
  await p.click('.m-host-address button[type=submit]:enabled');
  await p.visible('.m-host-pair input[type=password]');
  await pairDevice(p, target, '.m-host-pair', role);
  await waitForHost(p, target.id, 'online');
}

async function project(server) {
  const path = join(server.directory, '相同名称的项目');
  mkdirSync(path, { recursive: true });
  return (await server.admin.call('project.open', { path: realpathSync(path) })).project;
}

// 真实服务已经记录发送成功，仅这一次不把回执交还客户端。刷新后由人确认重试。
async function loseReceipt(p, b, right) {
  const core = b.app.orchestrator;
  const execute = core.execute;
  const ids = [];
  const locked = '[data-dispatch-item="locked"]';
  try {
    core.execute = async function (command, context) {
      const result = await execute.call(this, command, context);
      if (command.type === 'thread.send' && command.text === liveTask && result.ok) {
        ids.push(command.commandId);
        if (ids.length === 1) {
          return { ok: false, commandId: command.commandId, error: { code: 'internal', message: '模拟首次发送回执未到达' } };
        }
      }
      return result;
    };
    await p.click('[data-dispatch-send]');
    await p.visible(locked + ' [data-dispatch-chat]');
    await until(() => received(right).length === 2, '驱动实际已收到消息');
    assert.equal(await p.evaluate(selector => !!document.querySelector(selector), locked + ' [data-dispatch-move]'), false);
    await center(p, locked);
    await snapshot(p, 'missing-receipt');
    const before = await p.evaluate(() => { location.reload(); return performance.timeOrigin; });
    await until(() => p.evaluate(prev => prev !== performance.timeOrigin && document.readyState === 'complete' &&
      !!document.querySelector('[data-dispatch-item="locked"] [data-dispatch-resume]'), before), '刷新后回执仍待核实');
    assert.equal(ids.length, 1, '刷新不触发重试');
    await p.click(locked + ' [data-dispatch-resume]');
    assert.equal(await p.evaluate(s => !!document.querySelector(s), locked + ' [data-dispatch-project]'), false);
    await p.click(locked + ' [data-dispatch-confirm="send"]');
    await p.wait(() => document.querySelectorAll('[data-dispatch-item="sent"]').length === 3, '按原编号重试后收到回执');
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
    assert.deepEqual(received(right), ['write:' + onlineTask, 'write:' + liveTask]);
  } finally {
    core.execute = execute;
  }
}

async function primaryOffline(a, b) {
  const p = { ...await a.browser.page(a.url + '/#/inbox', true, { width: 320, height: 568 }), width: 320 };
  await waitForHost(p, b.id, 'online');
  await p.evaluate(async () => { await navigator.serviceWorker.register('/marina-sw.js', { updateViaCache: 'none' }); });
  await p.wait(() => !!navigator.serviceWorker.controller, '离线资源已接管');
  const cached = await p.evaluate(async () => {
    const name = (await caches.keys()).find(key => key.startsWith('marina-shell-'));
    return (await (await caches.open(name)).keys()).map(r => new URL(r.url).pathname);
  });
  for (const suffix of ['.js', '.css']) {
    assert.ok(cached.some(url => url.startsWith('/assets/DispatchPage-') && url.endsWith(suffix)));
  }
  await a.app.remote.close();
  await waitForHost(p, a.id, 'offline', 'connecting');
  await p.click('.m-app__dock .m-tools-trigger');
  await p.click('.m-tools[open] a[href="#/dispatch"]');
  await select(p, create + host, a.id);
  await p.fill(draft, cancelledTask);
  await p.click('[data-dispatch-queue]');
  await p.visible(queued + ' [data-dispatch-move]');
  assert.ok((await p.evaluate(() => document.querySelector('[data-dispatch-alternatives]').innerText)).includes(new URL(b.url).host));
  await p.click('[data-dispatch-jump]');
  await snapshot(p, 'primary-offline');
  await p.click(queued + ' [data-dispatch-remove]');
  await p.click(queued + ' [data-dispatch-delete]');
  await p.wait(() => !document.querySelector('[data-dispatch-item="queued"]'), '主动取消排队');
  await p.click('.m-dispatch > a[href="#/inbox"]');
  await waitForHost(p, b.id, 'online');
}

async function check(a, b, left, right) {
  const one = await project(a);
  const two = await project(b);
  assert.equal(one.title, two.title);
  assert.notEqual(one.id, two.id);
  const page = async (url, width) => ({ ...await a.browser.page(url, width < 640, { width, height: width === 320 ? 568 : 812 }), width });
  let p = await page(a.url + '/#/inbox', 320);
  try {
    await pairDevice(p, a, '.m-join', 'controller');
    await add(p, b, 'controller');
    await p.click('.m-app__dock .m-tools-trigger');
    await p.visible('.m-tools[open] a[href="#/dispatch"]');
    await snapshot(p, 'tools');
    await p.click('.m-tools[open] a[href="#/dispatch"]');
    await p.visible(create + host);
    assert.equal(await p.evaluate(s => document.querySelector(s).value, create + host), '');
    await select(p, create + host, b.id);
    await choose(p, create, two);
    await p.fill(draft, text);
    await p.click('[data-dispatch-check]');
    await p.visible('[data-dispatch-review]');
    assert.deepEqual(received(right), [], '只核对不写入');
    await p.click('[data-dispatch-create] button:not([data-dispatch-send])');
    await snapshot(p, 'selection');
    await p.back();
    await p.visible('.m-inbox-hosts');
    await p.forward();
    await p.visible(create);
    assert.equal(await p.evaluate(s => document.querySelector(s).value, draft), text);
    await b.app.remote.close();
    await p.visible('[data-dispatch-queue]');
    await p.click('[data-dispatch-queue]');
    await p.visible(queued);
    await p.wait(() => document.querySelector('[data-dispatch-note]')?.innerText.includes('该环境离线，任务已排队'), '离线入队回执');
    await p.visible('[data-dispatch-move]');
    assert.ok((await p.evaluate(() => document.querySelector('[data-dispatch-alternatives]').innerText)).includes(new URL(a.url).host));
    const saved = queued + ' [data-dispatch-saved]';
    await p.visible(saved);
    assert.ok((await p.evaluate(s => document.querySelector(s).textContent, saved)).includes(two.root));
    await p.click('[data-dispatch-jump]');
    await snapshot(p, 'queued-offline');

    const original = p;
    p = await page(a.url + '/#/dispatch', 375);
    await p.visible(queued + ' [data-dispatch-move]');
    assert.equal(await p.evaluate(() => document.querySelector('.m-dispatch__text').textContent), text);
    assert.ok((await p.evaluate(s => document.querySelector(s).textContent, saved)).includes(two.root));
    await original.click('[data-dispatch-move]');
    await select(original, queued + host, a.id);
    await choose(original, queued, one);
    await original.visible('[data-dispatch-confirm="move"]:enabled');
    await p.click('[data-dispatch-move]');
    await select(p, queued + host, a.id);
    assert.equal(await p.evaluate(s => document.querySelector(s).value, queued + ' [data-dispatch-project]'), '');
    await choose(p, queued, one);
    await center(p, queued + ' [data-dispatch-review]');
    await snapshot(p, 'reroute-confirm');
    await p.click('[data-dispatch-confirm="move"]');
    const moved = queued + '[data-environment="' + a.id + '"]';
    await p.visible(moved + ' [data-dispatch-resume]');
    await original.visible(moved);
    assert.equal(await original.evaluate(() => !!document.querySelector('[data-dispatch-confirm]')), false, '过期窗口不能继续确认原来的改派');
    assert.equal(await original.evaluate(() => !!document.querySelector('[data-dispatch-note]')), false, '原回执不再属于当前任务版本');
    assert.deepEqual(received(left), []);
    assert.deepEqual(received(right), []);
    await b.app.remote.listen();
    await p.wait(() => document.querySelector('[data-dispatch-move]') !== null, '另一主机恢复且项目已重新核对', 16000);
    await p.click('[data-dispatch-resume]');
    await p.visible('[data-dispatch-confirm="send"]:enabled');
    await p.click('[data-dispatch-confirm="send"]');
    await p.visible(sent + ' [data-dispatch-chat]');
    await original.visible(sent);
    await until(() => received(left).length === 1, '主环境收到用户确认的改派');
    assert.deepEqual(received(left), ['write:' + text]);
    assert.deepEqual(received(right), []);
    await center(p, sent);
    await snapshot(p, 'moved-once');

    await select(p, create + host, b.id);
    await p.fill(draft, onlineTask);
    await b.app.remote.close();
    await p.click('[data-dispatch-queue]');
    await p.visible(queued + ' [data-dispatch-move]');
    await b.app.remote.listen();
    await p.visible(queued + ' [data-dispatch-resume]');
    assert.deepEqual(received(right), [], '重连不能重放写操作');
    await p.click(queued + ' [data-dispatch-resume]');
    await p.visible(queued + ' [data-dispatch-project]');
    assert.equal(await p.evaluate(s => document.querySelector(s).value, queued + ' [data-dispatch-project]'), '');
    await choose(p, queued, two);
    await p.click(queued + ' [data-dispatch-confirm="send"]');
    const result = sent + '[data-environment="' + b.id + '"] [data-dispatch-chat]';
    await p.visible(result);
    assert.deepEqual(received(right), ['write:' + onlineTask]);
    assert.deepEqual(received(left), ['write:' + text]);
    await p.click(result);
    await p.visible('.m-thread h1[title]');
    assert.equal(await p.evaluate(() => new URLSearchParams(location.hash.split('?')[1]).get('env')), b.id);
    await p.back();
    await p.visible(result);
    await center(p, result);
    await snapshot(p, 'return-receipt');
    for (const [target, folder] of [[a, one], [b, two]]) {
      const { threads } = await target.admin.call('thread.list', {});
      assert.equal(threads.length, 1);
      assert.equal(threads[0].projectId, folder.id);
      assert.equal(threads[0].mode, 'supervised');
    }
    await select(p, create + host, b.id);
    await choose(p, create, two);
    await p.fill(draft, liveTask);
    await p.click('[data-dispatch-check]');
    await p.visible('[data-dispatch-review]');
    assert.equal(received(right).length, 1);
    await center(p, '[data-dispatch-send]');
    await snapshot(p, 'review-live');
    await loseReceipt(p, b, right);
    const threads = (await b.admin.call('thread.list', {})).threads;
    assert.equal(threads.length, 2);
    assert.ok(threads.every(thread => thread.projectId === two.id && thread.mode === 'supervised'));
    await select(p, create + host, b.id);
    await choose(p, create, two);
    await p.fill(draft, cancelledTask);
    await p.click('[data-dispatch-check]');
    await p.visible('[data-dispatch-send]');
    await b.app.remote.close();
    await p.click('[data-dispatch-queue]');
    await p.visible(queued + ' [data-dispatch-saved]');
    await b.app.remote.listen();
    await p.click(queued + ' [data-dispatch-resume]');
    await p.visible(queued + ' [data-dispatch-confirm="send"]:enabled');
    assert.equal(await p.evaluate(s => document.querySelector(s).value, queued + ' [data-dispatch-project]'), two.id);
    assert.equal(received(right).length, 2);
    const devices = (await b.admin.call('session.list', {})).devices;
    assert.equal(devices.length, 1);
    await b.admin.call('session.revokeDevice', { deviceId: devices[0].id });
    for (const tab of [original, p]) {
      await tab.wait(() => {
        const item = document.querySelector('[data-dispatch-item="queued"]');
        return item && !item.hasAttribute('data-environment') && !item.querySelector(
          '.m-dispatch__text,[data-dispatch-move],[data-dispatch-confirm],[data-dispatch-resume]');
      }, '撤销后旧卡片不展示正文、目录或操作');
      assert.ok(!await tab.evaluate(value => document.querySelector('.m-dispatch').innerText.includes(value), cancelledTask));
    }
    await center(p, queued);
    await snapshot(p, 'revoked');
    await p.click('.m-dispatch a[href="#/inbox?section=hosts"]');
    await p.visible('.m-host-dispatch');
    assert.ok(await p.evaluate(() => document.querySelector('.m-host-dispatch').getBoundingClientRect().height >= 44));
    assert.match(await p.evaluate(() => document.querySelector('.m-host-dispatch').textContent), /本机排队记录/);
    await add(p, b, 'controller');
    await p.click('.m-inbox-hosts > summary');
    await p.click('.m-host-dispatch');
    await p.visible(queued + ' [data-dispatch-remove]');
    assert.equal(await p.evaluate(() => !!document.querySelector('[data-dispatch-item="queued"] [data-dispatch-resume]')),
      false, '重新配对不能继承旧授权');
    assert.equal(await p.evaluate(t => document.querySelector('.m-dispatch').innerText.includes(t), cancelledTask), false);
    await p.click(queued + ' [data-dispatch-remove]');
    await p.click(queued + ' [data-dispatch-delete]');
    await original.wait(() => !document.querySelector('[data-dispatch-item="queued"]'), '取消后从另一窗口消失');
    assert.deepEqual(received(left), ['write:' + text]);
    assert.deepEqual(received(right), ['write:' + onlineTask, 'write:' + liveTask]);
    p = await page(a.local.url + '/#/inbox', 1280);
    await add(p, b, 'viewer');
    await p.click('.m-inbox-hosts > summary');
    assert.equal(await p.evaluate(() => !!document.querySelector('.m-host-dispatch')), false);
    await p.evaluate(() => { location.hash = '#/dispatch'; });
    await p.visible('.m-dispatch');
    assert.equal(await p.evaluate(s => !!document.querySelector(s), create), false);
    await snapshot(p, 'viewer');
    await primaryOffline(a, b);
    assert.deepEqual(received(left), ['write:' + text]);
    assert.deepEqual(received(right), ['write:' + onlineTask, 'write:' + liveTask]);
    console.log(JSON.stringify({ passed: steps.length, movedOnce: true, received: [1, 2], reconnectWrites: 0, revokedTabs: 2, receiptRecovered: true, offlinePrimary: true }));
  } catch (failure) {
    if (values.screenshots) {
      mkdirSync(values.screenshots, { recursive: true });
      writeFileSync(join(values.screenshots, 'failure.png'), await p.screenshot());
    }
    console.error(await p.evaluate(() => ({
      page: location.hash.split('?')[0], body: document.querySelector('.m-dispatch')?.innerText.slice(0, 500),
      error: document.querySelector('[role=alert]')?.textContent?.slice(0, 180),
    })));
    throw failure;
  }
}

const left = Object.assign(new FakeAdapter(), { id: 'codex' });
const right = Object.assign(new FakeAdapter(), { id: 'codex' });
await withMobileHost({ dist: resolve(values.dist ?? 'apps/web/dist'), extraAdapters: [['codex', left]] }, a =>
  withSecondHost(a, (root, remote) => check(root, remote, left, right), [['codex', right]]));
