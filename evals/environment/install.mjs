// 用临时工作树和一条自写的本地 Node 指令验证审批、执行顺序和重试，不安装真实项目依赖。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_CONNECTION_SCOPES } from '@marina/contracts';
import { dispatch } from '../../apps/server/src/rpc.ts';
import { makeRepo } from '../../apps/server/src/workspace/test-helpers.ts';
import { within } from '../../apps/server/src/workspace/checkout.ts';
import { until } from '../../tests/e2e/chrome.mjs';

const review = '[data-install-review]';
const confirm = 'dialog[open] [data-install-confirm]';
const textarea = '.m-composer__textarea';
const send = '.m-composer__row button';
const waiting = '[data-install="pending-approval"]';
const ready = '[data-install="pending"]';
const local = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const script = [
  "const fs = require('node:fs')",
  "fs.appendFileSync('started', process.argv[1])",
  "const timer = setInterval(() => { if (fs.existsSync('continue')) {",
  "  clearInterval(timer); fs.writeFileSync('installed', process.argv[1])",
  "} }, 30)",
  "setTimeout(() => process.exit(2), 20000).unref()",
].join('\n');
const command = [process.execPath, '-e', script, '参数 "1" & 空格'];
const next = [process.execPath, '-e', script, '参数 "2" & 空格'];

async function checkDialog(page, command, tree) {
  await page.visible(confirm);
  const state = await page.evaluate(() => {
    const dialog = document.querySelector('.m-install-dialog[open]');
    const elements = [dialog, ...dialog.querySelectorAll('.m-dialog__body, dd, pre, footer')];
    return { args: JSON.parse(dialog.querySelector('pre').textContent),
      paths: [...dialog.querySelectorAll('dd')].slice(0, 2).map(dd => dd.textContent),
      clipped: elements.some(el => el.scrollWidth > el.clientWidth + 1) ||
        dialog.getBoundingClientRect().right > innerWidth + 1 || document.documentElement.scrollWidth > innerWidth };
  });
  assert.deepEqual(state.args, command);
  assert.deepEqual(state.paths, [tree.projectRoot, tree.path]);
  assert.equal(state.clipped, false, '长参数和长目录不能超出对话框与屏幕');
}

export async function verifyInstall(browser, url, app, dir, adapter) {
  const core = app.orchestrator;
  const ws = core.modules.workspace;
  const cwd = realpathSync(makeRepo(dir, '需要初始化的长路径项目'));
  const settings = install => writeFileSync(join(cwd, 'marina.json'), JSON.stringify({ install }));
  const call = (method, params) => dispatch(app.ctx, local, method, params);
  const create = async () => {
    const { thread } = await call('thread.create', { cwd, projectRoot: cwd, driverId: 'fake', command: [process.execPath],
      worktree: 'new', title: '安装核对' });
    const tree = ws.getWorktree(thread.id);
    assert.ok(tree && within(realpathSync(dir), realpathSync(tree.path)));
    return tree;
  };
  const verifyStart = async (page, tree, expected, message, count) => {
    const started = join(tree.path, 'started');
    const installed = join(tree.path, 'installed');
    const release = () => writeFileSync(join(tree.path, 'continue'), 'ok');
    try {
      await until(() => existsSync(started), '临时安装程序开始运行');
      await page.visible('[data-install="running"]');
      assert.match(await page.evaluate(() => document.querySelector('[data-install] [role=status]').textContent),
        /正在安装|Installing/);
      assert.equal(existsSync(installed), false);
      assert.equal(adapter.sessions.length, count, '安装未结束时不启动智能体');
      assert.equal(ws.isReady(tree.threadId), false);
    } finally { release(); }
    await until(() => adapter.sessions.length === count + 1 && adapter.sessions[count].received.length > 0, '安装后启动智能体');
    assert.deepEqual(adapter.sessions[count].received, ['write:' + message]);
    assert.equal(ws.isReady(tree.threadId), true);
    assert.equal(readFileSync(started, 'utf8'), expected[3], '一次发送只安装一次');
    assert.equal(readFileSync(installed, 'utf8'), expected[3]);
    await page.visible('[data-install="done"]');
  };
  const count = adapter.sessions.length;
  settings(command);
  const tree = await create();
  const phone = await browser.page(url + '/#/threads/' + tree.threadId, true);
  const text = '保留这条草稿';
  await phone.visible(waiting);
  await phone.fill(textarea, text);
  assert.equal(await phone.evaluate(s => document.querySelector(s).disabled, send), true);
  await phone.click(review);
  await checkDialog(phone, command, tree);
  await phone.click('[data-install-cancel]');
  await phone.wait(() => !document.querySelector('.m-install-dialog[open]'), '取消审批');
  assert.equal(ws.listApprovals(cwd).length, 0);
  await phone.click(review);
  await checkDialog(phone, command, tree);
  settings(next);
  await phone.click(confirm);
  await phone.wait(() => !document.querySelector('.m-install-dialog[open]'), '过期确认关闭');
  assert.equal(ws.listApprovals(cwd).length, 0);
  await phone.click(review);
  await checkDialog(phone, next, tree);
  await phone.click(confirm);
  await phone.visible(ready);
  assert.equal(existsSync(join(tree.path, 'started')), false, '批准不自动执行');
  assert.equal(adapter.sessions.length, count);
  await phone.click(review);
  await phone.click(confirm);
  await phone.visible(waiting);
  assert.equal(ws.listApprovals(cwd).length, 0);
  await phone.click(review);
  await phone.click(confirm);
  await phone.visible(ready);
  settings(command);
  await phone.click(send);
  await phone.visible(waiting);
  assert.equal(await phone.evaluate(s => document.querySelector(s).value, textarea), text);
  assert.equal(existsSync(join(tree.path, 'started')), false);
  await phone.click(review);
  await checkDialog(phone, command, tree);
  await phone.click(confirm);
  await phone.visible(ready);
  await phone.click(send);
  await verifyStart(phone, tree, command, text, count);
  await phone.click(review);
  await phone.click(confirm);
  await until(() => !ws.commandApproval({ projectRoot: cwd, command, kind: 'install' }).approved, '在安装完成后撤回对应批准');
  assert.ok(ws.commandApproval({ projectRoot: cwd, command: next, kind: 'install' }).approved);
  assert.ok(ws.isReady(tree.threadId));

  // 已有客户端的首条消息先于核对到达。核对后须再次点击重试才会发出。
  const second = await create();
  const retry = '只在重试后送出';
  await call('thread.send', { threadId: second.threadId, clientMessageId: 'needs-install', text: retry });
  await until(() => core.getThread(second.threadId)?.statusReason === 'install-not-approved', '未批准消息被拦截');
  const desktop = await browser.page(url + '/#/threads/' + second.threadId);
  await desktop.visible(waiting);
  await desktop.click(review);
  await checkDialog(desktop, command, second);
  await desktop.click(confirm);
  await desktop.visible('[data-install-retry]');
  const originalSeq = core.getThread(second.threadId).lastSeq;
  assert.equal(adapter.sessions.length, count + 1);
  assert.equal(existsSync(join(second.path, 'started')), false);
  await desktop.click('[data-install-retry]');
  await verifyStart(desktop, second, command, retry, count + 1);
  await assert.rejects(call('thread.retry', { threadId: second.threadId, expectedLastSeq: originalSeq }), { code: 'conflict' });
  assert.deepEqual(adapter.sessions[count + 1].received, ['write:' + retry]);
  return { widths: [375, 1280], staleDialogRejected: true, staleSendKeptDraft: true, exactRevoke: true,
    startsBeforeInstall: 0, explicitDeliveries: 2, explicitRetries: 1, staleRetryRejected: true };
}
