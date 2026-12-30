// FR-ORG-01、02、03、10、11。只用回环服务和脚本化假驱动，不运行外部智能体。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createApp } from '../../apps/server/src/app.ts';
import { makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { FakeAdapter, FAKE_CAPABILITIES } from '../../apps/server/test/fake-adapter.ts';
import { createLiveTransport } from '../../apps/web/src/lib/live-transport.ts';
import { temporary } from '../../evals/perf/host.mjs';
import { chrome, until } from './chrome.mjs';
import { route } from './loopback-route.mjs';
import { pairDevice, verifyWidth } from './cross-environment-inbox.mjs';

const { values } = parseArgs({ options: { dist: { type: 'string' }, screenshots: { type: 'string' } } });
const site = resolve(values.dist ?? 'apps/web/dist');
const editor = '.m-composer__textarea:enabled';
const entry = '[data-tasks-open]';
const sheet = ':is(dialog.m-task-sheet[open],[data-workspace-panel=tasks])';
const summary = '.m-task__summary';
const prompt = '[data-task-prompt]';
const message = '[data-task-message]';
const send = '[data-task-send]:enabled';
const first = '核对移动导航的触摸区域';
const body = '整理返回检查结果\n' + '标签 <result> 作为原文保留';
const note = '  等子任务回复再发送。\n保留这行  ';
const draft = '  父对话未发送的中文草稿 🧭  ';
const task = id => '[data-task="' + id + '"]';
const value = (page, selector) => page.evaluate(s => document.querySelector(s)?.value, selector);
const exists = (page, selector) => page.evaluate(s => !!document.querySelector(s), selector);

const state = (page, id, status) => page.visible(task(id) + '[data-state="' + status + '"]');
const logs = [];
async function snapshot(p, name) {
  await verifyWidth(p);
  const excess = await p.evaluate(() => [...document.querySelectorAll(
    'dialog[open],dialog[open] .m-sheet__body,.m-task__summary,.m-task__content,.m-task-create,.m-task-actions,.m-task-mail,.m-tasks')]
    .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
    .map(el => [el.className, el.clientWidth, el.scrollWidth]));
  assert.deepEqual(excess, [], '面板不应横向溢出');
  if (values.screenshots) {
    mkdirSync(values.screenshots, { recursive: true });
    writeFileSync(join(values.screenshots, p.width + '-' + name + '.png'), await p.screenshot());
  }
  logs.push(name);
  console.log(JSON.stringify({ name, width: p.width }));
}

function agent(id) {
  return Object.assign(new FakeAdapter(), { id, capabilities: {
    ...FAKE_CAPABILITIES, supportsModelSelection: true, supportsTurnModel: true, supportsTurnEffort: true,
  } });
}

async function open(p) {
  await p.visible('.m-thread h1[title]');
  const details = '.m-thread__actions button[aria-pressed][aria-expanded]:is([title="对话详情"],[title="Thread details"])';
  await p.visible(details);
  if (await p.evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded') === 'false', details)) {
    await p.click(details);
  }
  await p.click(entry);
  await p.visible(sheet + ' .m-tasks');
}

const picker = '[data-task-create] [data-model-picker]';
const codeModel = 'gpt-6.3-astra';
const reviewModel = 'claude-opus-5-5';
const choice = (model, effort) => '[data-task-model="' + model + '"][data-task-effort="' + effort + '"]';

async function pickEffort(p, driver, model, level) {
  await p.click(picker);
  await p.click('[data-model-menu][open] [data-model-tab="' + driver + '"]');
  if (driver === 'codex') {
    // 程序默认模型没有已确认的档位，不猜测上限。
    assert.equal(await exists(p, '[data-model-menu] [data-model-levels=""]'), false);
  }
  await p.click('[data-model-menu][open] [data-model-levels="' + model + '"]');
  await p.click('[data-model-menu][open] [data-effort="' + level + '"]');
  await p.visible(picker + '[data-model="' + model + '"][data-current-effort="' + level + '"]');
  await p.visible('[data-task-choice="' + level + '"]');
}

async function composeTask(p, parent, app) {
  await p.fill(editor, draft);
  await open(p);
  await p.fill(prompt, body);
  assert.equal(await value(p, prompt), body, '第一段输入不能被更新表单状态覆盖');
  await p.fill('[data-task-title]', first);
  const model = codeModel;
  await pickEffort(p, 'codex', model, 'persistent');
  await p.click('[data-task-default-effort]');
  await p.visible(picker + '[data-current-effort=""]');
  await pickEffort(p, 'codex', model, 'persistent');
  await p.click('[data-task-worktree]');
  await snapshot(p, 'create');
  await p.back();
  await p.wait(() => !document.querySelector('dialog.m-task-sheet[open]'), '返回父线程');
  assert.equal(await value(p, editor), draft);
  assert.equal(app.orchestrator.delegation.list(parent).tasks.length, 0);
  await p.forward();
  await p.visible('[data-task-submit]:enabled');
  assert.equal(await value(p, prompt), body);
  assert.equal(await value(p, '[data-task-title]'), first);
  assert.equal(await p.evaluate(() => document.querySelector('[data-task-worktree]').checked), true);
  await p.visible(picker + '[data-model="' + model + '"][data-current-effort="persistent"]');
  await p.back();
  await p.wait(() => !document.querySelector('dialog.m-task-sheet[open]'), '收起未提交的任务');
  await open(p);
  await p.visible('[data-task-submit]:enabled');
  assert.equal(await value(p, prompt), body, '主动再打开，保留同一对话未发送的任务');
  await p.click('[data-task-submit]:enabled');
  await p.visible('.m-task[data-state="completed"] [data-task-chat]');
  const listing = app.orchestrator.delegation.list(parent);
  assert.equal(listing.tasks.length, 1);
  const t = listing.tasks[0];
  assert.ok(t.childThreadId);
  assert.equal(t.driverId, 'codex');
  assert.equal(t.model, model);
  assert.equal(t.effort, 'persistent');
  await p.visible(task(t.taskId) + ' ' + choice(model, 'persistent'));
  assert.equal(t.worktree, 'new');
  assert.equal(t.attempts.length, 1);
  const child = app.orchestrator.store.getThread(t.childThreadId);
  assert.deepEqual([child.model, child.effort, child.mode], [model, 'persistent', 'supervised']);
  assert.equal(child.workspace, 'worktree');
  assert.equal(await p.evaluate(() => document.querySelector('[data-task-result]')?.textContent), body);
  assert.equal(await exists(p, '[data-task-result] result, [data-task-action="retry"]'), false);
  await snapshot(p, 'completed');
  return t;
}

async function childMessages(p, target, parent) {
  await p.fill(message, note);
  assert.equal(await p.evaluate(() => document.querySelector('[data-task-recipient]').textContent),first);
  // 旧线程的输入框在地址变化和新页面提交之间仍在 DOM 中。先认准子对话标题。
  await p.click('[data-task-chat]');
  await until(() => p.evaluate(title => document.querySelector('.m-thread h1')?.textContent === title, first), '子对话加载完成');
  await p.visible(editor);
  assert.equal(await p.evaluate(() => location.hash), '#/threads/' + target.childThreadId);
  assert.equal(await value(p, editor), '');
  await open(p);
  await p.visible('[data-parent="true"] [data-task-chat]');
  await p.visible('[data-parent="true"] ' + choice(codeModel, 'persistent'));
  await p.visible('[data-parent=true] [data-task-recipient]');
  assert.equal(await p.evaluate(() => document.querySelector('[data-task-recipient]').textContent), '父对话');
  await p.visible('[data-related-log] [role=region]');
  assert.equal(await p.evaluate(() => document.querySelector('[data-related-log] [role=region]').ariaLabel), '父对话');
  assert.equal(await p.evaluate(() => document.querySelector('[data-task-chat]').hash), '#/threads/' + parent);
  assert.equal(await exists(p, '[data-task-action]'), false);
  await p.fill(message, '子对话回复父对话');
  await p.click(send);
  await p.visible('[data-task-mail] [data-delivery]');
  await snapshot(p, 'child');
  await p.back();
  await p.wait(() => !document.querySelector('dialog.m-task-sheet[open]'), '收起子任务');
  await p.back();
  await p.visible(sheet + ' [data-parent="false"] [data-task-message]');
  assert.equal(await value(p, message), note);
  assert.equal(await value(p, editor), draft);
  await p.click(send);
  await p.wait(() => document.querySelectorAll('[data-task-mail] [data-delivery]').length === 2, '父子消息各一条');
  assert.equal(await value(p, message), '');
  await snapshot(p, 'parent');
}

async function checkRole(browser, remote, admin, parent, currentId) {
  const width = 1280;
  const p = { ...await browser.page(remote + '/#/threads/' + parent, false, { width }), width };
  await pairDevice(p, { admin }, '.m-join', 'viewer');
  await p.visible('.m-thread h1[title]');
  if (values.screenshots) writeFileSync(join(values.screenshots, 'viewer-entry.png'), await p.screenshot());
  await open(p);
  await state(p, currentId, 'completed');
  assert.equal(await exists(p, '[data-task-action], [data-task-new], [data-task-create], [data-task-send]'), false);
  await p.visible('[data-child-panel] [data-related-log] .m-msg--agent');
  assert.equal(await exists(p, 'dialog[open]'), false, '桌面打开子对话时主对话不能被遮罩阻止');
  const layout = await p.evaluate(() => {
    const panel = document.querySelector('[data-workspace-panel=tasks]').getBoundingClientRect();
    const transcript = document.querySelector('.m-transcript').getBoundingClientRect();
    return { split: transcript.right <= panel.left + 1 && transcript.width > 300, parent: !!document.querySelector('[data-main-label]') };
  });
  assert.deepEqual(layout, { split: true, parent: true });
  await snapshot(p, 'viewer');
  return p;
}

async function closePanel(p) {
  await p.back();
  await p.wait(() => !document.querySelector('dialog.m-task-sheet[open],[data-workspace-panel=tasks]'), '收起任务面板');
}

async function nativeViewer(p, provider, currentId) {
  const taskId = 'provider-private-42';
  const received = [...provider.received];
  await closePanel(p);
  provider.report({ type: 'background.started', taskId, name: first, nativeAgent: true });
  const card = '[data-native-agent]';
  await p.click(card + ' summary[data-background="running"]');
  await p.visible(card + '[open] p');
  assert.equal(await exists(p, card + ' :is(button, input, textarea, a)'), false);
  assert.equal(await exists(p, '[data-reply-in-parent]'), false);
  assert.doesNotMatch(await p.evaluate(() => document.body.innerText), /provider-private-42/);
  await snapshot(p, 'native-viewer');
  provider.report({ type: 'background.ended', taskId });
  await p.visible(card + ' summary[data-background="ended"]');
  assert.deepEqual(provider.received, received);
  await open(p);
  await state(p, currentId, 'completed');
}

async function verifyGuest(browser, remote, admin, parent) {
  const grant = await admin.call('guest.create', { threadId: parent });
  try {
    const width = 375;
    const page = { ...await browser.page(remote + '/#' + new URLSearchParams({ guest: grant.token }),
      true, { width, height: 812 }), width };
    await page.visible('.m-guest__title');
    await page.visible('.m-notice');
    assert.equal(await exists(page, entry + ',[data-task-progress],[data-task-receipt],[data-task-chat],[data-task-action]'), false);
    await snapshot(page, 'single-thread-guest');
  } finally {
    await admin.call('guest.close', { id: grant.id });
  }
}

async function sameName(p, viewer, waiting) {
  await closePanel(p);
  await p.visible('[data-task-progress]');
  await p.visible('[data-task-receipt]');
  assert.equal(await p.evaluate(() => document.querySelectorAll('[data-task-receipt]').length), 1);
  assert.equal(await p.evaluate(() => document.querySelectorAll('[data-task-progress]').length), 1);
  await snapshot(p, 'receipts');
  await p.click('[data-task-receipt]');
  await p.visible('[data-task-result]');
  assert.equal(await p.evaluate(() => document.querySelector('[data-task-result]').textContent), body);
  assert.equal(await exists(p, '[data-task-action]'), false);
  await p.visible('[data-expanded="true"] ' + choice(codeModel, 'persistent'));
  await snapshot(p, 'specific-result');
  await closePanel(p);
  assert.equal(await value(p, editor), draft, '结果只用于查看，不向父对话的输入框拼接文字');
  await p.click('[data-task-progress]');
  await p.visible(task(waiting) + ' [data-task-action="stop"]');
  await p.visible(task(waiting) + ' ' + choice(reviewModel, 'max'));
  await snapshot(p, 'specific-progress');
  await closePanel(viewer);
  await viewer.click('[data-task-receipt]');
  await viewer.visible('[data-task-result]');
  assert.equal(await exists(viewer, '[data-task-action], [data-task-send], [data-task-submit], [data-task-stop-family]'), false);
  await closePanel(viewer);
  await viewer.click('[data-task-progress]');
  await viewer.visible(task(waiting) + ' [data-task-chat]');
  await viewer.visible(task(waiting) + ' ' + choice(reviewModel, 'max'));
  assert.equal(await exists(viewer, '[data-task-action], [data-task-send], [data-task-stop-family]'), false);
}

async function earlierAttempt(p, id) {
  await closePanel(p);
  const failed = '[data-background="failed"] [data-task-progress]';
  await p.click(failed);
  await p.visible('[data-task-history]');
  assert.equal(await exists(p, '[data-task-action],[data-task-result],[data-task-send]'), false);
  assert.match(await p.evaluate(() => document.querySelector('[data-task-history]').innerText), /第 1 次尝试/);
  await p.visible('[data-task-history] ' + choice('gpt-5.5', 'xhigh'));
  await snapshot(p, 'previous-attempt');
  await p.click('[data-task-current]');
  await p.visible(task(id) + ' [data-task-result]');
  assert.equal(await p.evaluate(s => document.querySelectorAll(s + ' [data-attempt]').length, task(id)), 4);
  const reached = await p.evaluate(s => {
    const rect = document.querySelector(s + ' .m-task__summary').getBoundingClientRect();
    const body = document.querySelector('dialog.m-task-sheet[open] .m-sheet__body').getBoundingClientRect();
    return rect.top >= body.top - 1 && rect.bottom <= body.bottom + 1;
  }, task(id));
  assert.equal(reached, true, '查看当前尝试时应实际滚动到该任务');
  await p.click(task(id) + ' .m-task__attempts summary');
  await p.visible(task(id) + ' [data-task-config]');
  assert.equal(await p.evaluate(s => document.querySelector(s + ' [data-task-config]').textContent, task(id)), 'codex · gpt-5.5 · xhigh');
  await snapshot(p, 'current-attempt');
}

async function stopGroup(phone, viewer, admin, parent, link) {
  const run = async (threadId, title) => (await admin.call('delegation.create', {
    threadId, title, driverId: 'codex', prompt: 'hang', commandId: randomUUID(),
  })).task;
  const a = await run(parent, '左侧任务');
  const b = await run(parent, '右侧任务');
  await state(phone, a.taskId, 'running');
  await state(phone, b.taskId, 'running');
  const c = await run(a.childThreadId, '下一级任务');
  const get = async job => (await admin.call('delegation.list', { threadId: job.parentThreadId }))
    .tasks.find(t => t.taskId === job.taskId);
  await until(async () => (await get(c)).state === 'running', '下一级任务开始');
  await state(viewer, b.taskId, 'running');
  assert.equal(await exists(viewer, '[data-task-stop-family]'), false);
  // 正好在手机取点和抬手之间刷新，不应关掉只读的范围预览。真正停止需等本轮核对结束。
  await phone.visible('[data-task-refresh]:enabled');
  link.pauseDownload();
  try {
    await phone.click('[data-task-refresh]:enabled');
    await phone.wait(() => document.querySelector('[data-task-refresh]')?.disabled, '刷新尚未完成');
    assert.ok(await exists(phone, '[data-task-stop-family]:enabled'), '后台刷新期间应能展开本机任务范围');
    await phone.click('[data-task-stop-family]:enabled');
    await phone.visible('[data-task-confirm-family]:disabled');
  } finally { link.resumeDownload(); }
  await phone.visible('[data-task-confirm-family]:enabled');
  await phone.click('[data-task-keep-family]');
  for (const job of [a, b, c]) assert.equal((await get(job)).state, 'running');
  await phone.click('[data-task-stop-family]:enabled');
  const brief = await run(parent, '短暂加入的任务');
  await state(phone, brief.taskId, 'running');
  assert.equal(await exists(phone, '[data-task-confirm-family]'), false);
  await admin.call('delegation.control', { threadId: parent, taskId: brief.taskId,
    attemptId: brief.attempts.at(-1).id, action: 'stop', commandId: randomUUID() });
  await state(phone, brief.taskId, 'stopped');
  assert.equal(await exists(phone, '[data-task-confirm-family]'), false, '任务范围恢复原状也不能重新启用旧确认');
  await snapshot(phone, 'stop-reset');
  await phone.click('[data-task-stop-family]:enabled');
  const d = await run(parent, '确认期间到达的任务');
  await state(phone, d.taskId, 'running');
  assert.equal(await exists(phone, '[data-task-confirm-family]'), false, '范围有变化时原确认失效');
  await phone.click('[data-task-stop-family]:enabled');
  await snapshot(phone, 'stop-confirmation');
  await phone.click('[data-task-confirm-family]:enabled');
  for (const job of [a, b, d]) {
    await state(phone, job.taskId, 'stopped');
    await state(viewer, job.taskId, 'stopped');
  }
  await until(async () => (await get(c)).state === 'stopped', '下一级任务获取退出证据');
  assert.equal(await exists(phone, '[data-task-stop-family], [data-task-confirm-family]'), false);
  await snapshot(phone, 'stopped');
}

async function botLimit(p, admin, app, url, root) {
  const credentials = { secret: 'mock_header_123456', botToken: '8675309:mock_bot_123456', botUsername: 'Ruddan_test_bot' };
  const { binding } = await admin.call('im.save', { binding: {
    platform: 'telegram', environmentId: app.getStatus().environmentId, name: '回环测试', projectId: root,
    driverId: 'claude', chatIds: ['123'], senderIds: ['17'], approverIds: ['25'], enabled: true, privacy: false, locale: 'zh',
  }, credentials, commandId: randomUUID() });
  const known = new Set(app.orchestrator.listThreads().map(t => t.id));
  const response = await fetch(url + binding.callbackPath, { method: 'POST',
    headers: { 'X-Telegram-Bot-Api-Secret-Token': credentials.secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ update_id: 101, message: { from: { id: 17 }, chat: { id: 123 }, text: '/ruddan run 查看机器人任务' } }),
  });
  assert.ok(response.ok);
  const added = () => app.orchestrator.listThreads().find(t => !known.has(t.id));
  await until(added, '本机机器人对话');
  const bot = added();
  assert.ok(bot);
  assert.equal((await admin.call('delegation.list', { threadId: bot.id })).createBlocked, 'im');
  await closePanel(p);
  await p.evaluate(id => { location.hash = '#/threads/' + id; }, bot.id);
  await until(() => p.evaluate(title => document.querySelector('.m-thread h1')?.title === title, bot.title), '显示机器人对话');
  await open(p);
  await p.visible('[data-task-blocked="im"]');
  assert.equal(await exists(p, '[data-task-create],[data-task-new],[data-task-submit]'), false);
  await snapshot(p, 'bot-limits');
}

async function controls(p, viewer, admin, parent, codex, claude) {
  await p.click('[data-task-new]');
  await p.fill(prompt, 'ask-permission');
  await p.fill('[data-task-title]', first);
  await p.visible(picker + '[data-current-effort=""]');
  await pickEffort(p, 'claude', reviewModel, 'max');
  await snapshot(p, 'review-choice');
  await p.click('[data-task-submit]:enabled');
  await p.visible('[data-state="waiting"] [data-task-action="stop"]');
  const rows = (await admin.call('delegation.list', { threadId: parent })).tasks.filter(row => row.title === first);
  assert.equal(rows.length, 2);
  const review = rows.find(row => row.driverId === 'claude');
  assert.deepEqual([review.model, review.effort, review.worktree], [reviewModel, 'max', 'root']);
  const waiting = review.taskId;
  await state(p, waiting, 'waiting');
  await state(viewer, waiting, 'waiting');
  assert.equal(await exists(viewer, '[data-task-result]'), true, '收到新任务不能把正在查看的结果挤走');
  await sameName(p, viewer, waiting);
  await p.fill(message, '只能排队，审批仍需人来处理');
  await p.click(send);
  await p.visible(task(waiting) + ' [data-delivery]');
  assert.equal((await admin.call('inbox.list', {})).items.filter(item => item.kind === 'approval').length, 1);
  assert.deepEqual(claude.sessions.at(-1).received, ['write:ask-permission']);
  await p.click('[data-task-action="stop"]:enabled');
  await snapshot(p, 'confirm-stop');
  await p.click('[data-task-confirm="stop"]');
  await state(p, waiting, 'stopped');
  await state(viewer, waiting, 'stopped');
  assert.equal(await exists(p, '[data-task-action="retry"]'), false);
  codex.failNextSpawn = true;
  const failing = (await admin.call('delegation.create', {
    threadId: parent, title: '连续失败的任务', prompt: '第三次失败后先手动复位', driverId: 'codex',
    model: 'gpt-5.5', effort: 'xhigh', commandId: randomUUID(),
  })).task.taskId;
  await state(p, failing, 'failed');
  await p.click(task(failing) + ' ' + summary);
  const row = async () => (await admin.call('delegation.list', { threadId: parent })).tasks.find(t => t.taskId === failing);
  const attempts = async n => until(async () => await p.evaluate((s, size) => document.querySelectorAll(s + ' [data-attempt]').length === size,
    task(failing), n), '收到第 ' + n + ' 次尝试');
  for (const step of [2, 3]) {
    codex.failNextSpawn = true;
    await p.click('[data-task-action="retry"]:enabled');
    await attempts(step);
    await state(p, failing, step === 2 ? 'failed' : 'circuitOpen');
  }
  await state(viewer, failing, 'circuitOpen');
  assert.equal(await exists(p, '[data-task-action="retry"]'), false);
  const blocked = await row();
  assert.equal(blocked.consecutiveStartFailures, 3);
  assert.equal(new Set(blocked.attempts.map(a => a.id)).size, 3);
  await snapshot(p, 'circuit');
  await p.click('[data-task-action="reset"]:enabled');
  await state(p, failing, 'pending');
  assert.equal((await row()).attempts.length, 3, '复位不自行启动');
  await p.click('[data-task-action="retry"]:enabled');
  await state(p, failing, 'completed');
  await attempts(4);
  assert.equal((await row()).attempts.length, 4);
  await p.visible(task(failing) + ' ' + choice('gpt-5.5', 'xhigh'));
  assert.equal((await row()).effort, 'xhigh');
  await snapshot(p, 'retry');
  return failing;
}

async function checkpoint(p, viewer, admin, parent, codex, root) {
  const { task: job } = await admin.call('delegation.create', {
    threadId: parent, title: '检查点待保存', prompt: 'hang', driverId: 'codex', commandId: randomUUID(),
  });
  const card = task(job.taskId);
  await state(p, job.taskId, 'running');
  const worker = codex.sessions.at(-1);
  const folder = join(root, '.git/refs/marina/checkpoints', job.childThreadId);
  mkdirSync(folder, { recursive: true });
  const lock = join(folder, '1.lock');
  writeFileSync(lock, 'test', { flag: 'wx' });
  writeFileSync(join(root, 'checkpoint.md'), '保留已执行的结果');
  worker.report({ type: 'text.delta', text: '不重做原任务' });
  worker.finishTurn();
  for (const page of [p, viewer]) {
    await state(page, job.taskId, 'waiting');
    if (!(await exists(page, card + ' [data-task-save-pending]'))) await page.click(card + ' ' + summary);
    await page.visible(card + ' [data-task-save-pending]');
    assert.equal(await exists(page, card + ' [data-task-send], ' + card + ' [data-task-action]'), false);
    assert.match(await page.evaluate(s => document.querySelector(s + ' [data-task-chat]').textContent, card),
      /单独打开子对话/);
    if (page === p) await page.visible(card + ' [data-checkpoint-retry]:enabled');
    else assert.equal(await exists(page,card+' [data-checkpoint-retry]'),false);
    await snapshot(page, 'save-pending');
  }
  await p.click(card + ' [data-task-chat]');
  await p.visible('[data-checkpoint-retry]:enabled');
  assert.equal(await p.evaluate(() => location.hash), '#/threads/' + job.childThreadId);
  unlinkSync(lock);
  await p.click('[data-checkpoint-retry]:enabled');
  await p.wait(() => !document.querySelector('[data-checkpoint-pending]'), '保存完成');
  await p.back();
  await state(p, job.taskId, 'completed');
  await state(viewer, job.taskId, 'completed');
  const result = (await admin.call('delegation.list', { threadId: parent })).tasks.find(t => t.taskId === job.taskId);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].state, 'completed');
  assert.ok(result.result?.includes('不重做原任务'));
  assert.deepEqual(worker.received, ['write:hang']);
  assert.equal(await value(p, editor), draft);
  await snapshot(p, 'saved-once');
}

async function verifyUnknown(browser, url, admin, parent, id) {
  const p = { ...await browser.page(url + '/#/threads/' + parent, true, { width: 375, height: 812 }), width: 375 };
  await pairDevice(p, { admin }, '.m-join', 'controller');
  await open(p);
  await state(p, id, 'unknown');
  const card = task(id);
  if (!(await exists(p, card + ' [data-task-action]'))) await p.click(card + ' ' + summary);
  assert.ok(await exists(p, card + ' [data-task-action="confirmRunning"]'));
  assert.equal(await exists(p, card + ' [data-task-action="retry"], ' + card + ' [data-task-send]'), false);
  const confirm = card + ' [data-task-confirm="confirmStopped"]';
  await p.click(card + ' [data-task-action="confirmStopped"]');
  await p.visible(confirm + ':disabled');
  await p.fill('[data-task-exit]', '2147483648');
  await p.visible(confirm + ':disabled');
  await snapshot(p, 'unknown');
  await p.evaluate(() => document.querySelector('[data-task-exit]').select());
  await p.fill('[data-task-exit]', '0');
  await p.click(confirm + ':enabled');
  await state(p, id, 'stopped');
  const final = (await admin.call('delegation.list', { threadId: parent })).tasks.find(t => t.taskId === id);
  assert.equal(final.state, 'stopped');
  assert.equal(final.attempts.length, 1, '核实退出过程没有重发任务');
  assert.equal(final.attempts[0].unproven, false);
  await snapshot(p, 'confirmed');
  // 重启只重放持久记录。旧结果在父对话中仍然可定位，每次完成只有一个入口。
  await closePanel(p);
  const done = (await admin.call('delegation.list', { threadId: parent })).tasks.filter(t => t.state === 'completed');
  assert.equal(done.length, 3);
  assert.equal(done.filter(t => t.result?.includes('不重做原任务')).length, 1);
  await p.visible('[data-task-receipt]');
  assert.equal(await p.evaluate(() => document.querySelectorAll('[data-task-receipt]').length), done.length);
  await p.click('[data-task-receipt]');
  await p.visible('[data-task-result]');
  assert.equal(await p.evaluate(() => document.querySelector('[data-task-result]').textContent), body);
  assert.equal(await value(p, editor), '', '配对窗口不继承另一台设备的输入，也不自动注入子任务结果');
  await snapshot(p, 'result-after-restart');
}

await temporary(async directory => {
  const claude = agent('claude');
  const codex = agent('codex');
  const start = () => createApp({ dataDir: join(directory, 'db'), staticDir: site, knownBinaries: [], idleReclaim: false,
    imFetch: async () => Response.json({ ok: true }),
    remoteBind: '127.0.0.1', remotePort: 0, adapters: new Map([['claude', claude], ['codex', codex]]) });
  let app = start();
  let browser, admin, phone;
  const link = await route();
  try {
    const { url } = await app.listen(0);
    const { port } = await app.remote.listen();
    admin = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    const root = realpathSync(makeRepo(directory, '港口任务'));
    const { thread } = await admin.call('thread.create', { title: '父对话', driverId: 'claude', command: ['claude'],
      mode: 'supervised', projectRoot: root });
    browser = chrome(directory);
    link.connect(Number(new URL(url).port));
    phone = { ...await browser.page(link.url + '/#/threads/' + thread.id, true, { width: 320, height: 568 }), width: 320 };
    const result = await composeTask(phone, thread.id, app);
    await childMessages(phone, result, thread.id);
    const viewer = await checkRole(browser, 'http://127.0.0.1:' + port, admin, thread.id, result.taskId);
    await nativeViewer(viewer, claude.sessions[0], result.taskId);
    const retried = await controls(phone, viewer, admin, thread.id, codex, claude);
    await stopGroup(phone, viewer, admin, thread.id, link);
    await earlierAttempt(phone, retried);
    await verifyGuest(browser, 'http://127.0.0.1:' + port, admin, thread.id);
    await checkpoint(phone, viewer, admin, thread.id, codex, root);
    // 服务重启后没有退出记录。用已配对的控制设备核实测试进程，不触碰任何真实进程。
    const { task: hanging } = await admin.call('delegation.create', {
      threadId: thread.id, driverId: 'codex', title: '重启前的任务', prompt: 'hang', commandId: randomUUID(),
    });
    await state(phone, hanging.taskId, 'running');
    await botLimit(phone, admin, app, url, root);
    admin.dispose();
    await app.close();
    app = start();
    const fresh = await app.listen(0);
    const remote = await app.remote.listen();
    admin = createLiveTransport({ url: fresh.url.replace('http:', 'ws:') + '/rpc' });
    await verifyUnknown(browser, 'http://127.0.0.1:' + remote.port, admin, thread.id, hanging.taskId);
    console.log(JSON.stringify({ passed: logs.length, driver: result.driverId, worktree: result.worktree, supervised: true,
      taskLink: true, history: true, selectedEfforts: ['persistent', 'max', 'xhigh'], cascade: true, guest: true, bot: true, restartReceipts: true,
      checkpointRetry: true, bidirectional: true, manualApproval: true, readOnly: true, reset: true, unknown: true }));
  } catch (e) {
    if (phone) {
      try {
        console.error(await phone.evaluate(() => ({
          dialogs: [...document.querySelectorAll('dialog[open]')].map(d => d.className),
          alerts: [...document.querySelectorAll('[role="alert"]')].map(el => el.textContent.slice(0, 180)),
          states: [...document.querySelectorAll('[data-task]')].map(t => t.dataset.state),
        })));
        if (values.screenshots) writeFileSync(join(values.screenshots, 'failure.png'), await phone.screenshot());
      } catch { /* 已经关闭的测试页面没有额外证据。 */ }
    }
    throw e;
  } finally {
    admin?.dispose();
    link.close();
    await Promise.all([browser?.close(), app.close()]);
  }
});
