// 这里切换 Chrome 的历史项，覆盖同地址的弹窗。系统按键和触屏手势需在对应设备另验。
import assert from 'node:assert/strict';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { until } from './chrome.mjs';
import { withMobileHost } from './mobile-host.mjs';
import { addHost, createThread, withSecondHost, verifyWidth } from './cross-environment-inbox.mjs';
import { choose } from './thread-project.mjs';

const dock = '.m-app__dock ';
const home = dock + 'a[href="#/inbox"]';
const chats = dock + 'a[href="#/threads"]';
const tools = dock + '.m-tools-trigger';
const review = 'dialog.m-tools[open] a[href="#/review"]';
const start = '.m-start .m-create__body textarea';
const field = 'dialog.m-new-thread[open] .m-create__body textarea';
const search = '.m-threads input[type=search]';
const status = '.m-threads button[data-filter=needsAction]';
const create = '.m-threads .m-page-head__side button';
const env = '.m-inbox-filter-env';
const project = '.m-inbox-filter-project';
const question = ' .m-request--question input:enabled';
const draft = '  未完成的计划 🧭\n保留前后空格  ';
const prompt = '  另一份首条消息\n尚未发送  ';
const keyword = '本机待回答';
const local = '只准备回复本机';
const remote = '北港的答复 🌊';
const reply = '在详情里继续输入';
const changed = '  审查期间的草稿\n检查前后空格  ';
const command = '终端草稿，只编辑，不执行';
const issue = 'example/mobile-check#844';
const title = '新的对话标题';

async function privateOnly(p) {
  const stored = await p.evaluate(words => [location.href, JSON.stringify(history.state), ...Object.values(localStorage),
    ...Object.values(sessionStorage)].some(value => words.some(word => value?.includes(word))), [
    '未完成的计划', '另一份首条消息', keyword, local, '北港的答复', reply, '审查期间的草稿', 'north-harbor',
    command, issue, title,
  ]);
  assert.equal(stored, false, '页面 URL、历史记录和两种浏览器存储均不应包含检索词、路径或草稿');
}

const read = (p, s) => p.evaluate(selector => document.querySelector(selector)?.value, s);

async function back(p, target) {
  await p.back();
  await p.visible(target);
}

async function checkHome(p) {
  await p.fill(start, draft);
  await p.click(tools);
  await p.visible(review);
  await p.back();
  await p.wait(() => !document.querySelector('dialog.m-tools[open]'), '只收起工具');
  assert.equal(await read(p, start), draft);
  await p.click(tools);
  await p.click(review);
  await p.visible('.m-queue h1');
  await back(p, start);
  assert.equal(await read(p, start), draft, '从工具页后退，保留首页草稿');
  await privateOnly(p);
}

async function checkModes(p, close) {
  const form = 'dialog.m-new-thread[open] ';
  const change = form + '[data-edit-path]';
  const folder = form + '.m-create__directory input';
  const ticket = form + '.m-issues input';
  const name = form + '.m-create__title input';
  const chat = form + '[data-return-chat]';
  const path = '/north-harbor/正在编辑';
  await p.visible(change + ', ' + folder);
  if (await p.evaluate(s => !!document.querySelector(s), change)) await p.click(change);
  await p.evaluate(s => document.querySelector(s).select(), folder);
  await p.fill(folder, path);
  await p.click(form + '.m-create__toolbar button[aria-pressed]');
  await p.fill(ticket, issue);
  await p.fill(field, prompt);
  if (!await p.evaluate(() => document.querySelector('dialog[open] .m-create__advanced').open)) {
    await p.click(form + '.m-create__advanced > summary');
  }
  await p.click(name);
  await p.fill(name, title);
  assert.equal(await read(p, name), title);
  await p.click(form + '[data-open-terminal]');
  await p.visible(chat);
  assert.equal(await read(p, field), '', '对话正文不能成为终端命令');
  await p.fill(field, command);
  await close();
  await p.forward();
  await p.visible(chat);
  assert.equal(await read(p, field), command, '回到终端才能看到未发送的命令');
  assert.equal(await read(p, folder), path);
  await privateOnly(p);
  await p.click(chat);
  await p.visible(ticket);
  assert.equal(await read(p, ticket), issue);
  assert.equal(await read(p, name), title);
  assert.equal(await read(p, field), prompt);
  await privateOnly(p);
}

async function checkTitleOnly(a, p) {
  await p.click(chats);
  await p.visible(search);
  await p.click(home);
  await p.visible(start);
  assert.equal(await read(p, start), '');
  const name = '.m-start .m-create__title input';
  const reveal = async () => {
    await p.visible('.m-start__toggle');
    if (!await p.evaluate(() => document.querySelector('.m-start__toggle').ariaExpanded === 'true')) {
      await p.click('.m-start__toggle');
    }
    if (!await p.evaluate(() => document.querySelector('.m-start .m-create__advanced').open)) {
      await p.click('.m-start .m-create__advanced > summary');
    }
    await p.visible(name);
  };
  await reveal();
  await p.click(name);
  await p.fill(name, title);
  assert.equal(await read(p, name), title);
  await p.click(tools);
  await p.click(review);
  await p.visible('.m-queue h1');
  const id = await createThread(a, keyword, 'ask-question');
  await until(async () => (await a.admin.call('inbox.list', {})).items.length === 1, '离开期间收到新提问');
  await back(p, '.m-inbox__card' + question);
  await p.visible('.m-start[data-compact]');
  await reveal();
  assert.equal(await read(p, name), title, '新增待办后，只有标题的草稿仍可继续编辑');
  await privateOnly(p);
  return id;
}

async function checkList(a, p, id) {
  await p.click(chats);
  const root = makeRepo(a.directory, 'north-harbor');
  await a.admin.call('project.open', { path: root });
  const entry = '.m-threads__row[href="#/threads/' + id + '"]';
  await p.visible(entry);
  await p.click(status);
  await p.fill(search, keyword);
  await p.visible(entry);
  const selected = async () => {
    assert.equal(await read(p, search), keyword);
    assert.equal(await p.evaluate(s => document.querySelector(s)?.getAttribute('aria-pressed'), status), 'true');
    await privateOnly(p);
  };
  const sheetProject = 'dialog.m-new-thread[open] .m-create__project select';
  await p.click(create);
  await p.visible(field);
  let path;
  await until(async () => !!(path = await p.evaluate(s => Array.from(document.querySelector(s)?.options ?? [])
    .find(o => o.value.endsWith('/north-harbor'))?.value, sheetProject)), '项目载入');
  await choose(p, sheetProject, path);
  await p.fill(field, prompt);
  await privateOnly(p);
  const close = async () => {
    await p.back();
    await p.wait(() => !document.querySelector('dialog.m-new-thread[open]'), '只关闭新建');
    await selected();
  };
  await close();
  await p.forward();
  await p.visible(field);
  assert.equal(await read(p, field), prompt, '只在回到原新建记录时恢复草稿');
  await until(async () => await read(p, sheetProject) === path, '恢复原草稿的项目');
  await close();
  await p.click(create);
  await p.visible(field);
  assert.equal(await read(p, field), '', '再次主动新建不应继承上次的草稿');
  await checkModes(p, close);
  await close();
  await p.click(entry);
  await p.visible('.m-thread' + question);
  await back(p, entry);
  await selected();
}

async function checkInbox(a, b, p) {
  const id = await createThread(b, keyword, 'ask-question', makeRepo(b.directory, 'north-harbor'));
  await createThread(b, '需要审批', 'ask-permission');
  const pending = async host => (await host.admin.call('inbox.list', {})).items.map(row => row.id).sort();
  await until(async () => (await pending(b)).length === 2, 'B 的两条待办');
  const original = [await pending(a), await pending(b)];
  await p.click(home);
  await addHost(p, b);
  const card = host => '.m-inbox__card[data-environment="' + host.id + '"]';
  const input = card(b) + question;
  await p.fill(card(a) + question, local);
  await choose(p, env, b.id);
  await p.visible(project);
  const path = await p.evaluate(s => Array.from(document.querySelector(s).options)
    .find(o => o.value.endsWith('/north-harbor'))?.value, project);
  assert.ok(path);
  await choose(p, project, path);
  await p.wait(() => document.querySelectorAll('.m-inbox__card').length === 1, 'B 的北港项目');
  await p.click('.m-inbox .m-chip:nth-child(2)');
  assert.equal(await read(p, input), '', '同名问题不能混用回复');
  await p.fill(input, remote);
  await p.click(card(b) + ' .m-inbox__thread');
  await p.visible('.m-thread' + question);
  assert.equal(await p.evaluate(() => location.hash), '#/threads/' + id + '?env=' + b.id);
  assert.equal(await read(p, '.m-thread' + question), remote);
  await p.evaluate(s => document.querySelector(s).select(), '.m-thread' + question);
  await p.fill('.m-thread' + question, reply);
  await back(p, input);
  assert.equal(await read(p, env), b.id);
  assert.equal(await read(p, project), path);
  assert.equal(await p.evaluate(() => document.querySelector('.m-inbox .m-chip:nth-child(2)')?.ariaPressed), 'true');
  assert.equal(await p.evaluate(() => document.querySelectorAll('.m-inbox__card').length), 1);
  assert.equal(await read(p, input), reply);
  await privateOnly(p);
  await verifyWidth(p);
  await choose(p, env, '');
  await p.visible(card(a) + question);
  assert.equal(await read(p, card(a) + question), local);
  assert.equal(await read(p, card(b) + question), reply);
  assert.deepEqual([await pending(a), await pending(b)], original, '历史切换没有替用户提交任何回复或审批');
}

async function checkComposer(a, p) {
  await p.click(chats);
  await p.visible(search);
  assert.equal(await read(p, search), '', '底栏新进入对话列表，不沿用旧记录的筛选');
  const id = await createThread(a, '草稿验证', '已发送');
  await p.click('.m-threads__row[href="#/threads/' + id + '"]');
  const editor = '.m-composer__textarea:enabled';
  await p.fill(editor, changed);
  await p.click('.m-thread__head a[href^="#/review/"]');
  await p.visible('.m-review h1');
  await back(p, editor);
  assert.equal(await read(p, editor), changed);
  await privateOnly(p);
  await verifyWidth(p);
  await back(p, search);
  await p.fill(search, '草稿验证');
  const previous = await p.evaluate(() => performance.timeOrigin);
  await p.evaluate(() => location.reload());
  await until(async () => {
    try { return await p.evaluate(() => performance.timeOrigin) !== previous; } catch { return false; }
  }, '刷新后生成了新的文档');
  await p.visible(search);
  assert.equal(await read(p, search), '', '刷新不从磁盘恢复检索词');
}

// 附加一个不会执行命令的终端适配器，与聊天驱动共用这次浏览器和服务。
const terminal = new FakeAdapter();
terminal.id = 'pty';
terminal.capabilities = { ...terminal.capabilities, output: 'terminal' };
await withMobileHost({ extraAdapters: [['pty', terminal]] }, host => withSecondHost(host, async (a, b) => {
  const width = 375;
  const page = { ...await a.browser.page(a.local.url + '/#/inbox', true, { width, height: 812 }), width };
  await checkHome(page);
  const id = await checkTitleOnly(a, page);
  await checkList(a, page, id);
  await checkInbox(a, b, page);
  await checkComposer(a, page);
  assert.equal(terminal.sessions.length, 0);
  console.log(JSON.stringify({ width, menu: true, start: true, forward: true, fresh: true,
    titleOnly: true, terminalDraft: true, issueDraft: true, folderDraft: true, commands: 0,
    threadFilters: true, environment: true, project: true, kind: true, reply: true, composer: true, privateOnly: true }));
}));
