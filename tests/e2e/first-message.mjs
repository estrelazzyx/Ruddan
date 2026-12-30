// FR-RMT-01、FR-THR-14。线程已建好，第一条消息已由驱动接收，但发件设备没有收到确认。
import assert from 'node:assert/strict';
import { route } from './loopback-route.mjs';
import { until } from './chrome.mjs';
import { withMobileHost } from './mobile-host.mjs';
import { area, send, list, prepare, newProjectThread } from './thread-project.mjs';

export async function lostFirstReceipt(dist, running = false) {
  const link = await route();
  try {
    return await withMobileHost({ dist, origins: [link.url] }, async host => {
      link.connect(host.port);
      if (running) host.fake.capabilities = { ...host.fake.capabilities, supportsSteer: true };
      const view = await prepare(host, 375, link.url);
      const { page } = view;
      const first = running ? 'hang' : '首条消息需要保留\n用户手动重试。  ';
      const commands = [];
      const core = host.app.orchestrator;
      const execute = core.execute.bind(core);
      core.execute = command => {
        if (['thread.send', 'thread.steer'].includes(command.type) && command.text === first.trim()) {
          commands.push({ type: command.type, id: command.commandId });
          if (commands.length === 1) link.pauseDownload();
        }
        return execute(command);
      };
      await newProjectThread(view, first);
      await until(() => host.fake.sessions[1]?.received.length === 1, '第一条消息已经抵达驱动');
      const session = host.fake.sessions[1];
      assert.deepEqual(session.received, ['write:' + first.trim()]);
      await page.network(true);
      link.disconnect();
      await page.wait(() => location.hash.startsWith('#/threads/'), '创建已经完成');
      const hash = await page.evaluate(() => location.hash);
      link.connect(host.port);
      await page.network(false);
      await page.visible(area + ':enabled');
      const value = () => page.evaluate(s => document.querySelector(s)?.value, area);
      assert.equal(await value(), first, '确认丢失时第一条消息应回到新建线程的输入框');
      await page.click(list);
      await page.click('.m-threads__row[href="' + hash + '"]');
      await page.visible(area + ':enabled');
      assert.equal(await value(), first);
      assert.equal(commands.length, 1, '切页和重连不能自动发送');
      await page.click(send);
      await until(async () => (await value()) === '', '手动重试收到原回执');
      assert.equal(commands.length, 2);
      assert.deepEqual(commands.map(c => c.type), ['thread.send', running ? 'thread.steer' : 'thread.send']);
      const { events } = await host.admin.call('thread.history', { threadId: hash.slice('#/threads/'.length) });
      const messages = events.filter(e => e.payload.type === 'user.message');
      assert.equal(messages.length, 1, '服务端只入账一条用户消息');
      assert.equal(messages[0].payload.messageId, commands[0].id);
      assert.ok(commands[0].id && commands[0].id === commands[1].id, '手动重试沿用原消息标识');
      assert.deepEqual(session.received, ['write:' + first.trim()]);
      assert.equal((await host.admin.call('thread.list', {})).threads.length, 2, '只有对照线程和新建线程');
      return { running, attempts: commands.length, delivered: session.received.length, noReplay: true, sameMessageId: true };
    });
  } finally { link.close(); }
}

export function delayedFirstReceipt(dist) {
  return withMobileHost({ dist }, async host => {
    const view = await prepare(host, 375);
    const { page, other } = view;
    const first = '首条消息有迟到的回执';
    const note = '已确认先前提交的首条消息';
    const draft = '当前线程正在编辑';
    const hold = Promise.withResolvers();
    const core = host.app.orchestrator;
    const execute = core.execute.bind(core);
    core.execute = async command => {
      const result = await execute(command);
      if (command.type !== 'thread.send' || command.text !== first) return result;
      await hold.promise;
      return { ...result, warning: note };
    };
    try {
      await newProjectThread(view, first);
      await until(() => host.fake.sessions[1]?.received.length === 1, '服务端已确认首条消息');
      await page.evaluate(() => history.back());
      await page.wait(() => location.hash === '#/threads' && !document.querySelector('dialog[open]'), '先返回列表');
      await page.click('.m-threads__row[href="#/threads/' + other + '"]');
      await page.fill(area + ':enabled', draft);
    } finally {
      hold.resolve();
      core.execute = execute;
    }
    // 服务端附带的固定提示确保浏览器确实收到了先前提交的回执。
    await page.wait(() => document.body.textContent.includes('已确认先前提交的首条消息'), '浏览器处理迟到回执');
    assert.equal(await page.evaluate(() => location.hash), '#/threads/' + other, '迟到回执不能抢走用户当前的页面');
    assert.equal(await page.evaluate(s => document.querySelector(s).value, area), draft);
    assert.deepEqual(host.fake.sessions.map(s => s.received), [['write:已有对话'], ['write:' + first]]);
    return { stayedOnThread: true, keptCurrentDraft: true, deliveries: 1 };
  });
}

if (import.meta.main) console.log(JSON.stringify(process.argv.includes('--late')
  ? await delayedFirstReceipt(process.argv[2]) : await lostFirstReceipt(process.argv[2], process.argv.includes('--running'))));
