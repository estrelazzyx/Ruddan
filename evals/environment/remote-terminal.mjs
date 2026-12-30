// FR-TRM-04 配对网关、正式 Web 与真实用户 Shell。仅操作临时目录和本次创建的主机。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { connectTerminalHost, terminalHostPaths } from '@marina/terminal-host';
import { checkDock } from './terminal-dock.mjs';
import { until } from '../../tests/e2e/chrome.mjs';
import { route } from '../../tests/e2e/loopback-route.mjs';
import { withMobileHost } from '../../tests/e2e/mobile-host.mjs';

const field = '.m-user-terminal .xterm-helper-textarea';
const live = () => document.querySelector('.m-transcript__wrap')?.dataset.sync === 'live';
// 线程详情到达后工具栏还会插入「查看变更」等操作，不能缓存按钮的下标。
const userButton = '.m-thread__actions > button:is([title="终端"],[title="Terminal"])';
const agentButton = '[data-raw-terminal]:is([title="原始终端"],[title="Raw terminal"])';
const focused = () => document.activeElement === document.querySelector('.m-user-terminal .xterm-helper-textarea');
const agentText = (page, panel = false) => page.evaluate(parent => Array.from(
  document.querySelectorAll(parent + ' .xterm-rows > div')).map(el => el.textContent.trimEnd()).join('\n'),
panel ? '.m-thread__terminal-sheet' : '.m-thread__live-terminal');
const output = page => page.evaluate(() => Array.from(document.querySelectorAll('.m-user-terminal .xterm-rows > div'))
  .map(el => el.textContent.trimEnd()).join('\n'));
async function input(page, text) {
  await page.fill(field, text);
  await page.press('Enter');
}

async function pair(page, admin, threadId, role) {
  const { code } = await admin.call('env.pair.create', { role });
  await page.fill('.m-join input[type=password]', code);
  await page.click('.m-join button[type=submit]:enabled');
  await page.wait(() => !document.querySelector('.m-join') && !!document.querySelector('.m-inbox,.m-thread'),
    '首次配对进入收件箱，重新配对可返回原线程');
  await page.evaluate(id => { location.hash = '#/threads/' + id; }, threadId);
  await page.wait(() => document.querySelector('.m-thread__title')?.textContent === '用户终端跨端恢复', '线程详情已加载');
  await page.wait(live, '进入远程线程');
}

async function openDuringRefresh(page, app, admin, active) {
  const runtime = app.ctx.terminals;
  const get = runtime.get;
  const resume = Promise.withResolvers();
  let paused = false;
  // 只延迟首次列表的宿主响应。配对、触摸、会话创建与退出均使用正式路径。
  runtime.get = async function (...args) {
    if (!paused) { paused = true; await resume.promise; }
    return get.apply(this, args);
  };
  try {
    await page.click(userButton);
    await until(() => paused, '等待本次首次列表');
    await page.click('[data-refresh-shell]');
  } finally {
    runtime.get = get;
    resume.resolve();
  }
  await page.visible(field);
  await page.wait(focused, '首次列表被刷新后仍能打开终端');
  const sessions = await active();
  assert.equal(sessions.length, 1, '首次刷新只打开一个 Shell');
  await admin.call('terminal.close', { terminalId: sessions[0].id });
  await page.wait(() => /终端已结束|Shell ended/.test(document.querySelector('.m-user-terminal [role=status]')?.innerText), '已结束');
  await page.click('[data-refresh-shell]');
  await page.visible('[data-new-shell]:enabled');
  assert.equal((await active()).length, 0, '刷新不重启已结束的 Shell');
  await page.click('[data-new-shell]');
}

async function check({ admin, app, browser, directory, port }, link) {
  link.connect(port);
  const cwd = realpathSync(directory) + '/远程终端';
  mkdirSync(cwd);
  const { thread } = await admin.call('thread.create', {
    title: '用户终端跨端恢复', cwd, driverId: 'pty',
    command: [process.execPath, join(import.meta.dirname, '../../apps/server/test/fixtures/fake-agent.mjs')],
  });
  const threadId = thread.id;
  const active = async () => (await admin.call('terminal.list', { threadId })).users
    .map(item => item.record).filter(record => record.endedAt === null);
  const page = await browser.page(link.url + '/', true);
  await pair(page, admin, threadId, 'controller');
  await openDuringRefresh(page, app, admin, active);
  await page.visible(field);
  await page.wait(focused, '新建终端连接并聚焦');
  const [record] = await active();
  assert.equal(record.cwd, cwd);
  const terminalId = record.id;
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  await input(page, 'export COUNT=470; echo $((COUNT+23)) > first; cat first');
  await until(async () => (await output(page)).includes('493'), '手机显示真实终端输出');
  assert.equal(readFileSync(join(cwd, 'first'), 'utf8'), '493\n');
  // 键盘、直接插入与输入法组合共同写一行，逐字核对，重复转发同样会失败。
  await page.fill(field, 'echo ');
  await page.press('a');
  await page.compose('zhongwen', '中文');
  await until(async () => (await output(page)).includes('a中文'), '按键与中文输入法按顺序回显');
  await input(page, ' > keys');
  await until(() => existsSync(join(cwd, 'keys')) && readFileSync(join(cwd, 'keys'), 'utf8'), '按键与输入法都能提交');
  assert.equal(readFileSync(join(cwd, 'keys'), 'utf8'), 'a中文\n');
  assert.equal(app.runner.has(threadId), false);
  assert.equal((await admin.call('terminal.snapshot', { threadId })).dataBase64, '');
  assert.equal(await page.evaluate(() => document.querySelector('.m-thread__live-terminal')?.getBoundingClientRect().height),
    0, '首次输出之前，空白终端不占用对话区域');
  // 同一线程再启动独立宿主中的智能体 PTY。程序是本地回显夹具，启动时不输入消息。
  await admin.call('thread.send', { threadId, clientMessageId: 'start', text: '', startOnly: true });
  await until(async () => (await agentText(page)).includes('fake-agent ready'), '配对设备能看到智能体独立终端');
  await page.wait(() => document.querySelector('.m-thread__live-terminal [data-output]')?.getBoundingClientRect().height > 0,
    '第一段真实输出让内嵌终端可见');
  await page.network(true);
  link.disconnect();
  await until(() => app.remote.authenticated === 0, '配对设备确实已断开');
  await page.wait(() => document.querySelector('.m-transcript__wrap')?.dataset.sync === 'offline', '设备显示断线');
  await input(page, 'echo no > offline');
  await until(async () => /断开|未连接|offline/i.test(await output(page)), '离线输入明确提示未发送');
  await admin.call('terminal.write', { terminalId, data: 'echo $((COUNT+32)) > gap; cat gap\r' });
  await admin.call('terminal.input', { threadId, session: 'agent', data: 'echo from-host\r' });
  await until(() => existsSync(join(cwd, 'gap')), '断线期间本机继续使用同一个 Shell');
  const started = performance.now();
  link.connect(port);
  await page.network(false);
  await page.wait(live, '手机重连', 18000);
  await until(async () => (await output(page)).includes('502'), '恢复断线期间的终端输出');
  await until(async () => (await agentText(page)).includes('from-host\n[turn-end]'), '恢复智能体断线期间的独立输出');
  const recoveryMs = Math.round(performance.now() - started);
  assert.deepEqual((await active()).map(item => item.id), [terminalId]);
  await input(page, 'echo $((COUNT+48)) >> resumed; cat resumed');
  await until(async () => (await output(page)).includes('518'), '重连后继续接收相同 Shell 的输出');
  assert.equal(readFileSync(join(cwd, 'resumed'), 'utf8'), '518\n');
  assert.equal(existsSync(join(cwd, 'offline')), false);
  assert.doesNotMatch(await output(page), /from-host|fake-agent/);
  await page.click('.m-thread__terminal-sheet .m-sheet__header button');
  await page.click(agentButton);
  await until(async () => (await agentText(page, true)).includes('from-host'), '原始终端接回之前的会话');
  await page.fill('.m-thread__terminal-sheet .xterm-helper-textarea', 'echo from-phone');
  await page.press('Enter');
  await until(async () => (await agentText(page, true)).includes('from-phone\n[turn-end]'), '远程原始终端收到输入');
  const snapshot = async params => Buffer.from((await admin.call('terminal.snapshot', params)).dataBase64, 'base64').toString();
  assert.doesNotMatch(await snapshot({ threadId, terminalId }), /from-phone|from-host|fake-agent/);
  assert.doesNotMatch(await snapshot({ threadId }), /export COUNT|resumed|unknown:/);
  assert.ok(!(await admin.call('thread.history', { threadId })).events.some(e => e.payload.type === 'user.message'));
  const { devices } = await admin.call('session.list', {});
  assert.equal(devices.length, 1);
  await admin.call('session.revokeDevice', { deviceId: devices[0].id });
  await page.visible('.m-join input[type=password]');
  assert.equal(await page.evaluate(() => !!document.querySelector('.xterm')), false);
  await until(() => app.remote.authenticated === 0, '撤销后释放远端连接');
  await pair(page, admin, threadId, 'viewer');
  assert.equal(await page.evaluate(query => !!document.querySelector(query), userButton + ',' + agentButton),
    false, '只读设备没有终端入口');
  assert.equal(await page.evaluate(() => !!document.querySelector('.xterm')), false);
  assert.deepEqual((await active()).map(item => item.id), [terminalId]);
  await admin.call('terminal.close', { terminalId });
  assert.equal((await active()).length, 0);
  await admin.call('terminal.input', { threadId, session: 'agent', data: 'exit 0\r' });
  await until(() => !app.runner.has(threadId), '本次智能体 PTY 已结束');
  return { viewport: 375, refreshDuringOpen: true, closedStayedClosed: true, sameShell: true,
    offlineInputReplayed: false, recoveredOutput: true, recoveryMs,
    keyboardAndIme: true, agentIsolated: true, rawInput: true, revoked: true, viewerTerminal: false, closed: true };
}

export async function remoteTerminal() {
  const link = await route();
  const previous = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  try {
    return await withMobileHost({ dist: process.env.MARINA_PROFILE_DIST, origins: [link.url], nativePty: true }, async host => {
      try { return { ...await check(host, link), desktop: await checkDock(host) }; }
      finally {
        const paths = terminalHostPaths(join(host.directory, 'db'));
        const client = await connectTerminalHost({ paths }).catch(() => null);
        try { await client?.shutdown(); } finally { client?.close(); }
      }
    });
  } finally {
    link.close();
    if (previous === undefined) delete process.env.SHELL; else process.env.SHELL = previous;
  }
}

if (import.meta.main) console.log(JSON.stringify(await remoteTerminal(), null, 2));
