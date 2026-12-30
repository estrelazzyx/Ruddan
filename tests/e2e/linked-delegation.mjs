// FR-ORG-01、03、10。双端授权、明确核对、首次尝试和离线停止。只使用临时回环服务。
import { RpcError } from '@marina/contracts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { FakeAdapter, FAKE_CAPABILITIES } from '../../apps/server/test/fake-adapter.ts';
import { withMobileHost } from './mobile-host.mjs';
import { pairDevice, waitForHost, withSecondHost, verifyWidth } from './cross-environment-inbox.mjs';
import { until } from './chrome.mjs';

const { values } = parseArgs({ options: { dist: { type: 'string' }, screenshots: { type: 'string' } } });
process.env.GIT_ALLOW_PROTOCOL = 'file';
const host = '[data-link-host]';
const project = '[data-link-project]';
const parent = '[data-link-thread]';
const prompt = '[data-task-prompt]';
const entry = '[data-workspace-tool="tasks"]';
const sheet = 'dialog.m-task-sheet[open]';
const value = (page, selector) => page.evaluate(s => document.querySelector(s)?.value, selector);
const exists = (page, selector) => page.evaluate(s => !!document.querySelector(s), selector);
const own = '仅在来源的父对话草稿';
const local = '仅在来源的委派草稿';
const remote = 'hang';
const last = '核对配对项目的汇总结果 🧭';
const title = '工作树联测 · 同名';
const item = id => '[data-linked-task="' + id + '"]';
const writes = actor => actor.sessions.flatMap(s => s.received);

function agent(id) {
  return Object.assign(new FakeAdapter(), { id, capabilities: {
    ...FAKE_CAPABILITIES, supportsModelSelection: true, supportsTurnModel: true, supportsTurnEffort: true,
  } });
}

async function open(p) {
  await p.visible('.m-thread h1[title]');
  if (p.width < 640) await p.click('[data-workspace-menu]');
  await p.click(entry);
  await p.visible(sheet + ' .m-tasks');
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

async function add(p, target, role) {
  await p.visible('.m-inbox-hosts > summary');
  if (!await p.evaluate(() => document.querySelector('.m-inbox-hosts').open)) await p.click('.m-inbox-hosts > summary');
  await p.fill('.m-inbox-hosts input[type=url]', target.url);
  await p.click('.m-host-address button[type=submit]:enabled');
  await p.visible('.m-host-pair input[type=password]');
  await pairDevice(p, target, '.m-host-pair', role);
  await waitForHost(p, target.id, 'online');
}

async function picture(p, name) {
  await verifyWidth(p);
  const issues = await p.evaluate(() => [...document.querySelectorAll(
    '.m-link-choice,.m-link-review,.m-link-review pre,.m-link-task,.m-link-task pre,.m-link-task button,.m-link-task a,.m-link-choice select,.m-stop-family button,.m-stop-scope button,[data-link-stop-preview]')]
    .filter(el => el.getClientRects().length && (el.clientWidth + 1 < el.scrollWidth && el.tagName !== 'SELECT' ||
      innerWidth < 640 && el.matches('a,button,select') && el.getBoundingClientRect().height < 43.9))
    .map(el => [el.tagName, el.className, el.scrollWidth, el.clientWidth, el.getBoundingClientRect().height]));
  assert.deepEqual(issues, [], name);
  if (values.screenshots) {
    mkdirSync(values.screenshots, { recursive: true });
    writeFileSync(join(values.screenshots, name + '.png'), await p.screenshot());
  }
  console.log(JSON.stringify({ name, width: p.width }));
}

async function chat(service, driver, root) {
  return (await service.admin.call('thread.create', {
    driverId: driver, command: [driver], mode: 'supervised', title: '同名项目中的对话', projectRoot: root,
  })).thread;
}

async function fromReceipt(page, done) {
  await page.visible('[data-task-receipt]');
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-task-receipt]').length), 1);
  await page.click('[data-task-receipt]');
  await page.visible(done + '[aria-current=true]');
  assert.equal(await exists(page, '[data-task-history],[data-link-result]'), false);
  await page.click(done + ' [data-link-check]');
  await page.visible(done + ' [data-link-result]');
  assert.equal(await page.evaluate(s => document.querySelector(s + ' [data-link-result]').textContent, done), last);
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-link-result]').length), 1);
  await picture(page, page.width + '-receipt');
}

async function split(a, b, origin, dest, done, completed) {
  const wide = { ...await a.browser.page(a.url + '/#/threads/' + origin.id, false, { width: 1280, height: 900 }), width: 1280 };
  await fromReceipt(wide, done);
  await wide.visible('[data-child-panel] ' + done);
  await wide.click(done + ' [data-link-child]');
  await wide.visible('[data-parent-split]');
  await wide.click('[data-parent-split]');
  await wide.visible('[data-child-panel] [data-task="' + completed.taskId + '"][data-expanded=true]');
  const opened = await wide.evaluate(() => {
    const [path, query] = location.hash.split('?');
    const params = new URLSearchParams(query);
    return { path, env: params.get('env'), child: params.get('child') };
  });
  assert.deepEqual(opened, { path: '#/threads/' + dest.id, env: b.id, child: completed.childThreadId });
  await picture(wide, '1280-target-split');
}

async function headerStop(a, b, sourceRoot, targetRoot, both) {
  const origin = await chat(a, 'claude', sourceRoot);
  const dest = await chat(b, 'codex', targetRoot);
  const width = both ? 320 : 1280;
  const p = { ...await a.browser.page(a.url + '/#/threads/' + origin.id, both, { width, height: both ? 640 : 900 }), width };
  const source = () => a.app.orchestrator.delegation.list(origin.id, true).links[0];
  const task = () => b.app.orchestrator.delegation.list(dest.id).tasks[0];
  await p.visible('.m-thread h1[title]');
  if (both) await p.click('[data-workspace-menu]');
  await p.click(entry);
  await select(p, host, b.id);
  await select(p, project, dest.projectId);
  await select(p, parent, dest.id);
  await p.fill(prompt, remote);
  await p.fill('[data-task-title]', title);
  await p.click('[data-task-submit]:enabled');
  await p.click('[data-link-submit]:enabled');
  await until(() => task()?.state === 'running', '配对任务在目标运行');
  await p.visible(item(source().id));
  if (both) await p.click('[data-tasks-close]');
  await a.admin.call('thread.send', { threadId: origin.id, clientMessageId: randomUUID(), text: 'hang' });
  const service = b.app.orchestrator.delegation;
  const { control } = service;
  const { lookup } = service.links;
  const writes = [];
  let reads = 0;
  try {
    service.links.lookup = function (input) { reads++; return lookup.call(this, input); };
    service.control = function (input, ...rest) { writes.push(input); return control.call(this, input, ...rest); };
    const button = '[data-thread-stop]:enabled';
    await p.click(button);
    await p.visible('[data-stop-scope] [data-stop-source-only]');
    await picture(p, width + '-choose-scope');
    assert.ok(await p.evaluate(() => document.activeElement?.matches('[data-stop-cancel]')), '默认焦点不应落在停止按钮');
    if (both) await p.press('Enter');
    else await p.click('[data-stop-cancel]');
    await p.wait(() => !document.querySelector('[data-stop-scope]'), '取消不会停止任一任务');
    assert.equal(source().state, 'unverified');
    assert.equal(task().state, 'running');
    await p.click(button);
    await p.visible('[data-stop-scope] [data-stop-source-only]');
    assert.equal(reads, 0, '单独停止来源前不读取目标');
    if (both) {
      await p.click('[data-stop-scope] [data-task-stop-family]');
      const line = '[data-link-stop-preview="' + source().id + '"]';
      await p.visible(line);
      assert.ok(await p.evaluate((s, text) => document.querySelector(s).textContent.includes(text), line, title));
      assert.equal(writes.length, 0, '核对不等于确认');
      await picture(p, width + '-confirm-both');
      await p.click('[data-stop-scope] [data-task-confirm-family]:enabled');
    } else await p.click('[data-stop-source-only]:enabled');
    await until(() => source().state === 'stopRequested', '来源已登记');
    await until(() => a.app.orchestrator.getThread(origin.id).status !== 'running', '主对话已中断');
    if (both) {
      await until(() => task().state === 'stopped', '目标第一次尝试已停止');
      assert.equal(reads, 2, '只在核对和确认时读取');
      assert.equal(writes.length, 1);
      assert.equal(writes[0].threadId, dest.id);
      assert.equal(writes[0].taskId, task().taskId);
      assert.equal(writes[0].attemptId, task().attempts[0].id);
      assert.equal(writes[0].action, 'stop');
      assert.equal(source().state, 'stopRequested', '请求受理不代表用户已核对实际退出');
    } else {
      assert.equal(task().state, 'running');
      assert.equal(reads, 0);
      assert.equal(writes.length, 0);
    }
    console.log(JSON.stringify({ width, both, pairedChecks: reads, remoteStops: writes.length, remoteState: task().state }));
  } catch (error) {
    await picture(p, width + '-stop-failure');
    throw error;
  } finally {
    service.control = control;
    service.links.lookup = lookup;
  }
}

async function readOnly(a, origin) {
  const admin = (await a.admin.call('session.list', {})).devices.find(d => d.role === 'controller');
  assert.ok(admin);
  await a.admin.call('session.revokeDevice', { deviceId: admin.id });
  const viewer = { ...await a.browser.page(a.url + '/#/threads/' + origin.id, true, { width: 375, height: 812 }), width: 375 };
  await pairDevice(viewer, a, '.m-join', 'viewer');
  await viewer.click('[data-task-receipt]');
  await viewer.visible('[data-task-history]');
  assert.equal(await exists(viewer, '[data-link-host],[data-linked-task],[data-link-result],[data-link-child],[data-task-submit],[data-thread-stop],[data-task-stop-family],[data-stop-scope]'), false);
  assert.equal(await viewer.evaluate(() => document.body.innerText.includes('核对配对项目的汇总结果')), false);
  await picture(viewer, '375-viewer');
}

async function exercise(a, b, left, right) {
  const origin = await chat(a, 'claude', realpathSync(makeRepo(a.directory, '同名项目')));
  const dest = await chat(b, 'codex', realpathSync(makeRepo(b.directory, '同名项目')));
  const sibling = await chat(b, 'codex', dest.projectId);
  const sourceTasks = () => a.app.orchestrator.delegation.list(origin.id, true);
  const remoteTasks = () => b.app.orchestrator.delegation.list(dest.id).tasks;
  const p = { ...await a.browser.page(a.url + '/#/inbox?section=hosts', true, { width: 320, height: 620 }), width: 320 };
  const editor = '.m-composer__textarea:enabled';
  const reload = '[data-task-refresh]:enabled';
  try {
    await pairDevice(p, a, '.m-join', 'controller');
    await add(p, b, 'controller');
    await p.evaluate(id => { location.hash = '#/threads/' + id; }, origin.id);
    await p.fill(editor, own);
    await open(p);
    await p.visible(host);
    assert.equal(await value(p, host), '');
    await p.fill(prompt, local);
    await select(p, host, b.id);
    await p.visible(project);
    assert.equal(await value(p, project), '');
    assert.equal(await exists(p, prompt), false);
    await select(p, project, dest.projectId);
    await p.visible(parent);
    assert.equal(await value(p, parent), '');
    await select(p, parent, dest.id);
    await p.visible(prompt);
    assert.equal(await value(p, prompt), '');
    await p.fill(prompt, remote);
    await p.fill('[data-task-title]', title);
    await p.click('[data-task-worktree]');
    await select(p, parent, sibling.id);
    await p.visible(prompt);
    assert.equal(await value(p, prompt), '');
    await select(p, parent, dest.id);
    await p.visible(prompt);
    assert.equal(await value(p, prompt), remote);
    await p.click('[data-task-submit]:enabled');
    await p.visible('[data-link-review]');
    assert.equal(remoteTasks().length, 0);
    assert.equal(sourceTasks().links.length, 0);
    await picture(p, 'review');
    await p.click('[data-link-edit]');
    await p.back();
    await p.wait(() => !document.querySelector('dialog.m-task-sheet[open]'), '返回来源父对话');
    assert.equal(await value(p, editor), own);
    await p.forward();
    await p.visible(prompt);
    assert.equal(await value(p, prompt), remote);
    await p.click('[data-task-submit]:enabled');
    await p.visible('[data-link-submit]');
    await b.app.remote.close();
    await p.visible('[data-link-unavailable]');
    assert.equal(await exists(p, prompt), false, '离线后绝不显示来源草稿或提交按钮');
    await picture(p, 'offline-draft');
    await b.app.remote.listen();
    await p.visible(prompt);
    assert.equal(await value(p, prompt), remote);
    assert.equal(await exists(p, '[data-link-submit]'), false);
    assert.deepEqual(writes(right), []);
    await p.click('[data-task-submit]:enabled');
    await p.click('[data-link-submit]:enabled');
    await until(() => remoteTasks()[0]?.state === 'running', '目标运行');
    const first = sourceTasks().links[0];
    const card = item(first.id);
    const worker = remoteTasks()[0];
    assert.equal(worker.worktree, 'new');
    assert.equal(b.app.orchestrator.getThread(worker.childThreadId).mode, 'supervised');
    assert.deepEqual(writes(right), ['write:' + remote]);
    assert.equal(b.app.orchestrator.delegation.list(sibling.id).tasks.length, 0);
    await p.click(card + ' [data-link-check]');
    await p.visible(card + ' [data-link-progress="running"]');
    const childHref = await p.evaluate(s => document.querySelector(s)?.getAttribute('href'), card + ' [data-link-child]');
    assert.equal(childHref, '#/threads/' + worker.childThreadId + '?env=' + b.id);
    await picture(p, 'running');
    await p.click(card + ' [data-link-child]');
    await p.visible('[data-parent-chat]');
    const fromChild = await p.evaluate(() => ({
      hash: location.hash, parent: document.querySelector('[data-parent-chat]').getAttribute('href'),
      title: document.querySelector('.m-thread h1')?.textContent,
    }));
    assert.equal(fromChild.hash, childHref);
    assert.equal(fromChild.title, title);
    const [path, search] = fromChild.parent.split('?');
    assert.equal(path, '#/threads/' + dest.id);
    assert.equal(new URLSearchParams(search).get('env'), b.id);
    await p.back();
    await p.visible(card + ' [data-link-check]');
    assert.equal(await p.evaluate(() => location.hash), '#/threads/' + origin.id);
    assert.equal(await value(p, editor), own);
    assert.equal(await exists(p, card + ' [data-link-child]'), false, '重新打开后需要重新核对');
    await p.click(card + ' [data-link-check]');
    await p.visible(card + ' [data-link-child]');
    await p.click('[data-task-stop-family]:enabled');
    await p.visible('[data-link-stop-preview]');
    await p.click('[data-task-keep-family]');
    assert.equal(sourceTasks().links[0].state, 'unverified');
    assert.equal(remoteTasks()[0].state, 'running');
    await p.click('[data-task-stop-family]:enabled');
    await p.visible('[data-link-stop-preview]');
    await b.app.remote.close();
    await p.visible(card + ' [data-link-offline]');
    assert.equal(await exists(p, card + ' [data-link-child]'), false);
    assert.equal(await exists(p, '[data-task-confirm-family],[data-link-stop-preview]'), false, '掉线撤回旧确认');
    await p.click('[data-task-stop-family]:enabled');
    await p.visible('[data-link-stop-warning]');
    await p.click('[data-task-confirm-family]:enabled');
    await p.visible(card + '[data-state="stopRequested"]');
    await picture(p, 'stop-offline');
    assert.equal(remoteTasks()[0].state, 'running');
    await b.app.remote.listen();
    await p.visible(card + ' [data-link-check]');
    assert.equal(remoteTasks()[0].state, 'running', '重连不能代人补发停止');
    await p.click(card + ' [data-link-check]');
    await p.click(card + ' [data-link-stop]');
    assert.equal(remoteTasks()[0].state, 'running');
    await p.click(card + ' [data-link-confirm-action]');
    await until(() => remoteTasks()[0].state === 'stopped', '目标停止');
    await p.click(card + ' [data-link-check]:enabled');
    await p.click(card + ' [data-link-confirm="stopped"]:enabled');
    await p.visible(card + '[data-state="stopped"]');
    assert.equal(a.app.orchestrator.hasBackground(origin.id), false);
    assert.deepEqual(writes(right), ['write:' + remote]);
    await p.click('[data-task-new][aria-expanded="false"]');
    await p.visible(prompt);
    assert.equal(await value(p, prompt), '');
    await p.fill(prompt, last);
    await p.fill('[data-task-title]', title);
    await p.click('[data-task-submit]:enabled');
    // 目标已接受第二次委派，仅丢弃回执。保留原标识，不能出现第二个发送按钮。
    const service = b.app.orchestrator.delegation;
    const original = service.create;
    const start = right.startSession;
    let finish;
    let submits = 0;
    try {
      // 先让用户看到执行中，再让目标独立完成，来源不能继续显示过时的进度。
      right.startSession = function (input, emit) {
        return start.call(this, input, event => {
          if (event.type === 'turn.ended' && event.reason === 'completed') finish = () => emit(event);
          else emit(event);
        });
      };
      service.create = async function (data) {
        const result = await original.call(this, data);
        if (data.prompt === last && ++submits === 1) throw new RpcError('internal', '模拟接收方回执丢失');
        return result;
      };
      await p.click('[data-link-submit]:enabled');
      await until(() => typeof finish === 'function', '模拟目标暂缓完成');
      await p.visible('[data-link-pending]');
      assert.equal(await exists(p, '[data-link-submit],[data-task-submit]'), false);
      assert.equal(submits, 1);
    } finally { service.create = original; right.startSession = start; }
    const second = sourceTasks().links.find(row => row.id !== first.id);
    const done = item(second.id);
    const lookup = service.links.lookup;
    let checks = 0;
    try {
      service.links.lookup = function (input) { checks++; return lookup.call(this, input); };
      await p.click(done + ' [data-link-check]');
      await p.visible(done + ' [data-link-progress="running"]');
      finish();
      await until(() => remoteTasks().some(x => x.state === 'completed'), '第二个同名任务已完成');
      await p.visible(done + ' [data-link-updated]');
      assert.equal(await exists(p, done + ' [data-link-progress],' + done + ' [data-link-result]'), false);
      assert.equal(checks, 1, '进度变化不应自动读取结果');
      assert.equal(sourceTasks().links.find(x => x.id === second.id)?.state, 'unverified');
      await picture(p, 'needs-recheck');
    } finally { service.links.lookup = lookup; }
    await p.click(done + ' [data-link-check]');
    await p.visible(done + ' [data-link-result]');
    await picture(p, 'completed');
    await p.click(done + ' [data-link-confirm="completed"]:enabled');
    await p.visible(done + '[data-state="completed"]');
    assert.equal(await exists(p, card + ' [data-link-result]'), false);
    await p.visible(prompt);
    assert.equal(await value(p, prompt), '', '人工核对成功后不应残留已送达的草稿');
    assert.equal(await exists(p, '.m-tasks [role=alert]'), false);
    const notSent = '这份内容未送达，撤回后应保留';
    const prior = sourceTasks().links.length;
    try {
      service.create = async () => { throw new RpcError('conflict', '模拟未接收该委派'); };
      await p.fill(prompt, notSent);
      await p.click('[data-task-submit]:enabled');
      await p.click('[data-link-submit]:enabled');
      await p.visible('[data-link-pending]');
      assert.equal(sourceTasks().links.length, prior + 1);
    } finally { service.create = original; }
    const missing = sourceTasks().links.find(row => row.state === 'unverified').id;
    await p.visible(item(missing));
    await p.click(item(missing) + ' [data-link-check]');
    await p.click(item(missing) + ' [data-link-withdraw]');
    await p.click(item(missing) + ' [data-link-confirm-action]');
    await p.click(item(missing) + ' [data-link-confirm="withdrawn"]:enabled');
    await p.visible(item(missing) + '[data-state="withdrawn"]');
    await p.visible(prompt);
    assert.equal(await value(p, prompt), notSent, '撤回未送达的任务时保留输入');
    assert.equal(await exists(p, '.m-tasks [role=alert]'), false);
    assert.equal(a.app.orchestrator.hasBackground(origin.id), false);
    assert.deepEqual(writes(right), ['write:' + remote, 'write:' + last]);
    assert.deepEqual(writes(left), []);
    assert.equal(sourceTasks().tasks.length, 0);
    assert.ok(!JSON.stringify(sourceTasks()).includes(dest.projectId));
    await p.visible(host);
    await p.click('[data-tasks-close]');
    await fromReceipt(p, done);
    await split(a, b, origin, dest, done, remoteTasks().find(t => t.state === 'completed'));
    await p.click('[data-task-new][aria-expanded=false]');
    await p.visible(prompt);
    assert.equal(await value(p, prompt), notSent);
    const primaryStarts = left.sessions.length, remoteStarts = right.sessions.length;
    await headerStop(a, b, origin.projectId, dest.projectId, true);
    await headerStop(a, b, origin.projectId, dest.projectId, false);
    const device = (await b.admin.call('session.list', {})).devices[0];
    await b.admin.call('session.revokeDevice', { deviceId: device.id });
    await p.visible('[data-link-unavailable]');
    assert.equal(await exists(p, '[data-link-result],[data-link-child],[data-task-prompt]'), false);
    await select(p, host, '');
    await p.visible(prompt);
    assert.equal(await value(p, prompt), local);
    await p.click(reload);
    await picture(p, 'revoked');
    await readOnly(a, origin);
    console.log(JSON.stringify({ passed: true, primaryStarts, remoteStarts, pairedStop: true, sourceOnly: true,
      reconnectActions: 0, parentStop: true, lostReceiptRecovered: true, staleProgressCleared: true, automaticReads: 0, childBack: true, verifiedReceipt: true, split: true, readOnly: true, verified: sourceTasks().links.map(x => x.state), draftRestored: true }));
  } catch (error) {
    if (values.screenshots) {
      mkdirSync(values.screenshots, { recursive: true });
      writeFileSync(join(values.screenshots, 'failure.png'), await p.screenshot());
    }
    console.error(await p.evaluate(() => ({ path: location.hash.split('?')[0],
      task: document.querySelector('.m-tasks')?.innerText.slice(0, 680),
      alert: document.querySelector('[role=alert]')?.textContent?.slice(0, 140) })));
    throw error;
  }
}

const left = agent('claude');
const right = agent('codex');
await withMobileHost({ dist: resolve(values.dist ?? 'apps/web/dist'), extraAdapters: [['claude', left]] }, a =>
  withSecondHost(a, (root, dest) => exercise(root, dest, left, right), [['codex', right]]));
