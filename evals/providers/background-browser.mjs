/** FR-PRV-06、FR-INB-10。独立回环服务、实际 Web 构建与浏览器，提供方按指定顺序发事件。 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { it } from 'node:test';
import { createApp } from '../../apps/server/src/app.ts';
import { dispatch } from '../../apps/server/src/rpc.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { local } from '../../apps/server/test/provider-fixture.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';

const staticDir = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
const status = '.m-thread__status-row';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'marina-provider-bg-'));
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  mkdirSync(join(root, 'browser'));
  const adapter = new FakeAdapter();
  const app = createApp({ dataDir: join(root, 'host'), staticDir, knownBinaries: [], idleReclaim: false,
    adapters: new Map([['fake', adapter]]) });
  t.after(async () => {
    try { await app.close(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });
  const call = (method, params) => dispatch(app.ctx, local, method, params);
  return { root, cwd, adapter, app, call };
}

async function fits(page) {
  const tooWide = await page.evaluate(() => {
    const elements = document.querySelectorAll('html, .m-thread__status-row, .m-tool__head, .m-task-status, .m-wait-form, dialog[open]');
    return Array.from(elements).filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.className || el.tagName, el.clientWidth, el.scrollWidth]);
  });
  assert.deepEqual(tooWide, []);
}

for (const width of [320, 1280]) {
  it('FR-PRV-06 · ' + width + 'px 工具未确认、后台任务跨回合结束、失败保留和重载历史', async t => {
    const { root, cwd, adapter, app, call } = fixture(t);
    const { thread } = await call('thread.create', { title: '任务进度', projectRoot: cwd, command: [process.execPath], driverId: 'fake' });
    assert.ok(thread.projectId, '生成审查卡需要关联项目');
    const threadId = thread.id;
    const send = clientMessageId => call('thread.send', { threadId, text: 'hang', clientMessageId });
    const { url } = await app.listen(0);
    const address = url + '/#/threads/' + threadId;
    await send('first');
    await until(() => adapter.sessions[0]?.received.length === 1, '第一条消息');
    const session = adapter.sessions[0];
    const report = event => session.report(event);
    const launch = taskId => report({ type: 'background.started', taskId, name: '校对' + '后台汇总任务'.repeat(14) });
    const end = (taskId, outcome) => report({ type: 'background.ended', taskId, outcome });
    const tool = callId => report({ type: 'tool.call', callId, name: 'Build', summary: '执行构建' });
    const result = callId => report({ type: 'tool.result', callId, summary: '构建完成', ok: true });
    const browser = chrome(join(root, 'browser'));
    let page;
    const count = (selector, n) => until(() => page.evaluate((s, expected) =>
      document.querySelectorAll(s).length === expected, selector, n), selector + ' 数量 ' + n);
    const badge = regex => until(async () => regex.test(await page.evaluate(s => document.querySelector(s)?.textContent, status)), '线程状态 ' + regex);
    try {
      page = await browser.page(address, width < 600, { width });
      await page.visible('.m-composer__textarea');
      tool('ok');
      result('ok');
      tool('unknown');
      launch('private-worker-one');
      launch('private-worker-two');
      await page.visible('.m-tool--done');
      await page.visible('.m-tool--running');
      await count('[data-background="running"]', 2);
      assert.match(await page.evaluate(() => document.querySelector('.m-task-status').textContent), /校对后台汇总任务/);
      await fits(page);
      session.finishTurn();
      await badge(/后台执行中|Running in background/);
      await page.visible('.m-tool--unknown');
      await count('.m-tool--running', 0);
      await page.click('.m-tool--unknown button');
      await page.visible('.m-tool--unknown .m-composer__hint');
      await fits(page);
      end('private-worker-one');
      end('private-worker-one');
      await count('[data-background="running"]', 1);
      await badge(/后台执行中|Running in background/);
      end('private-worker-two', 'failed');
      await badge(/后台任务需核对|Check background tasks/);
      await count('[data-background="failed"]', 1);
      await count('[data-background="ended"]', 1);
      assert.equal((await call('inbox.list', {})).items.filter(item => item.kind === 'review').length, 0);
      await send('second');
      await until(() => session.received.length === 2, '第二条消息');
      tool('unknown');
      result('unknown');
      launch('private-worker-one');
      session.finishTurn();
      await badge(/后台执行中|Running in background/);
      end('private-worker-one');
      await count('[data-background="ended"]', 2);
      await count('.m-tool--done', 2);
      await count('.m-tool--unknown', 1);
      assert.equal((await call('inbox.list', {})).items.filter(item => item.kind === 'review').length, 1);
      // 用独立页面重新连接，防止只核对到第一张页面上的暂存状态。
      page = await browser.page(address, width < 600, { width });
      await count('[data-background="ended"]', 2);
      await count('[data-background="failed"]', 1);
      await count('[data-background="running"], .m-tool--running', 0);
      await count('.m-tool--done', 2);
      await count('.m-tool--unknown', 1);
      assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /private-worker-/);
      await fits(page);

      // FR-ORG-02 · 同名后台任务与原生子智能体并存，不能根据名字推断可操作性。
      const editor = '.m-composer__textarea';
      const note = '请在父对话整理核对结果';
      await page.fill(editor, note);
      const child = '[data-native-agent]';
      const name = '同名 agent 任务';
      report({ type: 'background.started', taskId: 'private-worker-ordinary', name });
      report({ type: 'background.started', taskId: 'private-worker-child', name, nativeAgent: true });
      await count('[data-background="running"]', 2);
      await count(child, 1);
      await page.click(child + ' summary');
      await page.visible('[data-reply-in-parent]');
      await count(child + ' button', 1);
      await count(child + ' input, ' + child + ' textarea', 0);
      await fits(page);
      end('private-worker-ordinary');
      await count(child + ' [data-background="running"]', 1);
      end('private-worker-child');
      await count(child + ' [data-background="ended"]', 1);
      if (!await page.evaluate(() => document.querySelector('[data-native-agent]').open)) {
        await page.click(child + ' summary');
      }
      await page.click('[data-reply-in-parent]');
      await page.wait(() => document.activeElement.matches('.m-composer__textarea'), '只聚焦父对话输入框');
      assert.equal(await page.evaluate(() => document.activeElement.value), note);
      assert.equal(await page.evaluate(() => location.hash), '#/threads/' + threadId);
      assert.equal(session.received.length, 2);
      await page.click('.m-composer__row button:enabled');
      await until(() => session.received.length === 3, '用户主动将草稿发给父对话');
      assert.equal(session.received[2], 'write:' + note);
      assert.equal(adapter.sessions.length, 1);
      page = await browser.page(address, width < 600, { width });
      await count(child + ' [data-background="ended"]', 1);
      await page.click(child + ' summary');
      const card = await page.evaluate(() => document.querySelector('[data-native-agent]').innerText);
      assert.match(card, /同名 agent 任务/);
      assert.match(card, /开始|Started/);
      assert.match(card, /结束|Ended/);
      assert.doesNotMatch(card, /private-worker-/);
      await fits(page);
    } catch (error) {
      if (page) t.diagnostic(await page.evaluate(() => document.body.innerText.slice(-620)).catch(() => '页面未打开'));
      throw error;
    } finally { await browser.close(); }
  });
}

async function choose(page, selector, value) {
  await until(() => page.evaluate((s, v) => {
    const select = document.querySelector(s);
    if (!select || select.disabled || !Array.from(select.options).some(o => o.value === v && !o.disabled)) return false;
    select.value = v;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, selector, value), '选择等待条件');
}

for (const width of [320, 1280]) {
  it('FR-INB-10 · ' + width + 'px 设置等待、保留草稿、另一页撤销、子任务结束只提醒一次', async t => {
    const { root, cwd, adapter, app, call } = fixture(t);
    const create = async title => (await call('thread.create', {
      title, projectRoot: cwd, command: [process.execPath], driverId: 'fake',
    })).thread.id;
    const a = await create('发布准备');
    const b = await create('检查上游更改与兼容性'.repeat(8));
    const get = async () => (await call('thread.get', { threadId: a })).thread;
    const reminders = async () => (await call('inbox.list', {})).items.filter(i => i.threadId === a && i.kind === 'waiting');
    const { url } = await app.listen(0);
    const browser = chrome(join(root, 'browser'));
    const address = url + '/#/threads/' + a;
    const text = '发布记录还需补充 📝';
    const field = '.m-composer__textarea';
    const button = '.m-composer__row button';
    let page;
    const open = async () => {
      await page.click('.m-thread__more summary');
      await page.click('[data-wait-open]');
      await page.visible('[data-wait-kind]');
    };
    const capture = async name => {
      if (process.env.MARINA_WAIT_IMAGES) await writeFile(join(process.env.MARINA_WAIT_IMAGES, name + '-' + width + '.png'), await page.screenshot());
    };
    const draft = () => page.evaluate(s => document.querySelector(s).value, field);
    try {
      page = await browser.page(address, width < 600, { width });
      await page.visible(field);
      await open();
      await choose(page, '[data-wait-minutes]', '5');
      await fits(page);
      const from = Date.now();
      await page.click('[data-wait-submit]:enabled');
      await page.visible('[data-wait-active="timer"]');
      const dueAt = (await get()).waitingFor.dueAt;
      assert.ok(dueAt >= from + 300000 && dueAt <= Date.now() + 300000);
      await page.fill(field, text);
      await page.visible(button + ':disabled');
      assert.equal(await draft(), text);
      await fits(page);
      const other = await browser.page(address, false, { width: 1280 });
      await other.click('[data-wait-stop]');
      await page.visible(button + ':enabled');
      assert.equal(await draft(), text);
      assert.equal((await get()).waitingFor, null);
      await call('thread.send', { threadId: b, text: 'hang', clientMessageId: 'upstream' });
      await until(() => adapter.sessions[0]?.received.length === 1, '上游线程启动');
      const worker = adapter.sessions[0];
      worker.report({ type: 'background.started', taskId: 'child', name: '兼容性测试' });
      await open();
      await choose(page, '[data-wait-kind]', 'thread');
      await choose(page, '[data-wait-thread]', b);
      await page.visible('[data-wait-submit]:enabled');
      const chosen = await page.evaluate(() => document.querySelector('[data-wait-target]').textContent);
      assert.ok(chosen.includes(b.slice(-6)) && chosen.includes('project') && chosen.includes('检查上游更改与兼容性'.repeat(8)));
      await fits(page);
      await capture('choose-thread');
      await page.click('[data-wait-submit]');
      await page.visible('[data-wait-active="thread"]');
      await other.visible('[data-wait-active="thread"]');
      assert.equal(await page.evaluate(() => document.querySelector('[data-wait-link]').getAttribute('href')), '#/threads/' + b);
      await fits(page);
      await capture('waiting');
      worker.finishTurn();
      assert.equal((await get()).status, 'waiting');
      assert.deepEqual(await reminders(), []);
      worker.report({ type: 'background.ended', taskId: 'child' });
      worker.report({ type: 'background.ended', taskId: 'child' });
      await page.visible(button + ':enabled');
      await other.wait(() => !document.querySelector('[data-wait-active]'), '第二个页面收到唤醒');
      assert.equal(await draft(), text);
      assert.equal((await reminders()).length, 1);
      assert.equal(adapter.sessions.length, 1, '定时或依赖到期都不能自动发消息');
      await page.click(button);
      await until(() => adapter.sessions.length === 2 && adapter.sessions[1].received.length === 1, '由用户确认发送');
      assert.deepEqual(adapter.sessions[1].received, ['write:' + text]);
      assert.deepEqual(await reminders(), []);
    } catch (error) {
      if (page) {
        t.diagnostic(await page.evaluate(() => document.body.innerText.slice(-620)).catch(() => '页面未打开'));
        await capture('failed').catch(() => undefined);
      }
      throw error;
    } finally { await browser.close(); }
  });
}
