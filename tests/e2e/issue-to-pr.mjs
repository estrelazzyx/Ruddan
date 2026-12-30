// FR-ORG-14 · 点选关联工单创建对话，在本机核对 PR 正文。只取消预览，不执行发布。
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createApp } from '../../apps/server/src/app.ts';
import { listAudit } from '../../apps/server/src/permissions/audit.ts';
import { git, makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { createLiveTransport } from '../../apps/web/src/lib/live-transport.ts';
import { temporary } from '../../evals/perf/host.mjs';
import { chrome, until } from './chrome.mjs';
import { verifyWidth } from './cross-environment-inbox.mjs';
import { choose } from './thread-project.mjs';

// 防止预览入口回归时把测试仓库的 URL 当作可访问远端。
process.env.GIT_ALLOW_PROTOCOL = 'file';
const { values } = parseArgs({ options: { dist: { type: 'string' }, screenshots: { type: 'string' } } });
const form = 'dialog.m-new-thread[open] ';
const compose = 'dialog[open]:has(.m-publish) ';
const project = 'example/' + 'mobile-project-'.repeat(5) + 'preview';
const issueURL = number => 'https://github.com/' + project + '/issues/' + number;
const original = '核对关联工单 ' + 'long-title-'.repeat(6);
const description = '复核返回行为\n保留原始描述';
const read = (page, selector) => page.evaluate(s => document.querySelector(s)?.textContent.trim(), selector);

async function snapshot(page, name) {
  await verifyWidth(page);
  const overflow = await page.evaluate(() => [...document.querySelectorAll(
    'dialog[open],dialog[open] .m-sheet__body,dialog[open] .m-dialog__body,.m-issues,.m-issues__list,.m-issues__row,.m-publish')]
    .filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
    .map(el => [el.className, el.scrollWidth, el.clientWidth]));
  if (values.screenshots) {
    mkdirSync(values.screenshots, { recursive: true });
    writeFileSync(join(values.screenshots, page.width + '-' + page.locale + '-' + name + '.png'), await page.screenshot());
  }
  assert.deepEqual(overflow, [], '不能横向溢出');
}

async function create(page, client, root, seeded, issue) {
  const initial = (await client.call('thread.list', {})).threads.length;
  const projectSelect = form + '.m-create__project select:has(option[value=add])';
  await choose(page, projectSelect, root);
  await choose(page, form + '.m-create__project select:has(option[value=root])', 'root');
  await page.click(form + '.m-create__toolbar button[aria-pressed]');
  await page.click(form + '.m-issues__actions button:first-child');
  const row = form + '.m-issues__row:has(a[href="' + issue + '"])';
  await page.visible(row);
  const filter = form + '.m-issues .m-issues > input';
  await page.fill(filter, issue.split('/').at(-1));
  await page.visible(row);
  const start = row + ' > button:first-of-type';
  assert.match(await read(page, start), /新建线程|New thread/);
  await page.evaluate(s => document.querySelector(s).closest('.m-issues__list')
    .scrollIntoView({ block: 'center', behavior: 'instant' }), row);
  const bounds = await page.evaluate(s => {
    const row = document.querySelector(s);
    const list = row.closest('.m-issues__list').getBoundingClientRect();
    const link = row.querySelector('a').getBoundingClientRect();
    const button = row.querySelector('button').getBoundingClientRect();
    return { height: list.height, linkBottom: link.bottom - list.top, buttonBottom: button.bottom - list.top };
  }, row);
  console.log(JSON.stringify({ locale: page.locale, width: page.width, ...bounds }));
  await snapshot(page, 'issue');
  assert.ok(Math.max(bounds.linkBottom, bounds.buttonBottom) <= bounds.height + 1, '首条工单和新建按钮应同时完整可见');
  await page.click(start);
  await page.visible('.m-thread h1[title]');
  const id = await page.evaluate(() => location.hash.split('/')[2]);
  assert.ok(id && id !== seeded);
  const created = await client.call('thread.get', { threadId: id });
  assert.equal(created.thread.projectId, root);
  assert.deepEqual(created.issues.map(item => item.url), [issue]);
  assert.equal((await client.call('thread.list', {})).threads.length, initial + 1);
  const changes = '.m-thread a[href="#/review/' + id + '"]';
  if (!await page.evaluate(s => !!document.querySelector(s), changes)) {
    await page.click('.m-thread__actions button[aria-expanded=false]');
  }
  await page.click(changes);
  await page.visible('.m-review');
  return id;
}

async function review(page, db, id, issue) {
  const action = '.m-review__bar:has(> small) > button:nth-of-type(2)';
  await page.visible(action + ':enabled');
  assert.match(await read(page, action), /创建 PR|Create PR/);
  const audit = () => listAudit(db, id).filter(item => /^push-/.test(item.action)).map(item => item.action);
  for (const [name, text, expected] of [
    ['automatic', description, description + '\n\nRelated: ' + issue],
    ['opt-out', description, description],
    ['already-linked', description + '\n' + issue, description + '\n' + issue],
  ]) {
    await page.click(action + ':enabled');
    const include = compose + '.m-issues input[type=checkbox]';
    await page.visible(include);
    assert.equal(await page.evaluate(s => document.querySelector(s).checked, include), true);
    if (name === 'opt-out') await page.click(include);
    for (const [field, value] of [['input[maxlength="256"]', '修复返回'], ['textarea', text]]) {
      const selector = compose + '.m-publish ' + field;
      await page.evaluate(s => document.querySelector(s).select(), selector);
      await page.fill(selector, value);
    }
    const preview = compose + '.m-dialog__footer button.m-btn--primary:enabled';
    assert.match(await read(page, preview), /核对发布内容|Review details/);
    await page.click(preview);
    await page.visible(compose + 'pre');
    assert.equal(await read(page, compose + 'pre'), expected);
    await snapshot(page, name);
    const count = audit().length;
    const cancel = compose + '.m-dialog__footer button:first-child';
    assert.match(await read(page, cancel), /取消|Cancel/);
    await page.click(cancel);
    await until(() => audit().length === count + 1, '记录取消发布');
  }
  assert.deepEqual(audit(), ['push-rejected', 'push-rejected', 'push-rejected']);
}

await temporary(async directory => {
  const root = realpathSync(makeRepo(directory, 'issue-to-pr'));
  git(root, ['switch', '-qc', 'feature/417']);
  git(root, ['remote', 'add', 'origin', 'https://github.com/' + project + '.git']);
  const before = git(root, ['rev-parse', 'HEAD']);
  const agent = Object.assign(new FakeAdapter(), { id: 'codex' });
  const app = createApp({ dataDir: join(directory, 'app'), staticDir: resolve(values.dist ?? 'apps/web/dist'),
    knownBinaries: [], idleReclaim: false, adapters: new Map([['codex', agent]]) });
  let client, browser, page;
  try {
    const { url } = await app.listen(0);
    client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    browser = chrome(directory);
    for (const [width, locale, number] of [[320, 'zh', 417], [320, 'en', 418]]) {
      const issue = issueURL(number);
      const { thread } = await client.call('thread.create', { title: original, driverId: 'codex', command: ['codex'],
        projectRoot: root, worktree: 'root', issue: issue + '?from=browser#note' });
      page = { ...await browser.page(url + '/#/threads?new=1', true, { width, height: 568 }), width, locale };
      if (locale === 'en') {
        await page.visible(form + '.m-create__project');
        await page.evaluate(() => {
          localStorage.setItem('marina.device.v1', JSON.stringify({ locale: 'en' }));
          location.reload();
        });
        await page.wait(() => document.documentElement.lang === 'en', '英文新建页');
      }
      const id = await create(page, client, root, thread.id, issue);
      await review(page, app.orchestrator.store.db, id, issue);
      assert.equal(git(root, ['rev-parse', 'HEAD']), before);
      assert.equal(agent.sessions.length, 0, '选中工单只创建对话，不自动启动智能体');
      assert.ok(!(await client.call('thread.get', { threadId: id })).pr);
      console.log(JSON.stringify({ width, locale, newChats: 1, autoLink: true, optOut: true, deduplicated: true, cancelled: 3 }));
    }
  } catch (error) {
    if (page) {
      console.error(await page.evaluate(() => ({ path: location.hash, dialogs: [...document.querySelectorAll('dialog[open]')].map(d => d.className),
        text: document.body.innerText.slice(-660), alerts: [...document.querySelectorAll('[role=alert]')].map(e => e.innerText) })));
      if (values.screenshots) {
        mkdirSync(values.screenshots, { recursive: true });
        writeFileSync(join(values.screenshots, 'failure.png'), await page.screenshot());
      }
    }
    throw error;
  } finally { await browser?.close(); client?.dispose(); await app.close(); }
});
