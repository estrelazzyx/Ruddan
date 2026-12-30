// 从两台主机的同名待办进入详情。B 上查看变更、断线与迟到的回执不得切换到 A。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeRepo, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { until } from './chrome.mjs';
import { addHost, createThread, pairDevice, verifyWidth, waitForHost, withSecondHost } from './cross-environment-inbox.mjs';
import { withMobileHost } from './mobile-host.mjs';
import { area, send } from './thread-project.mjs';

async function scenario(a, b) {
  const title = '同名待办';
  const question = await createThread(a, title, 'ask-question');
  await createThread(b, title, 'ask-permission');
  const project = makeRepo(b.directory, '跨环境草稿');
  const review = await createThread(b, title, '查看变更', project);
  write(join(project, 'src/a.js'), 'console.log("only-on-B")\n');
  await until(async () => (await b.admin.call('inbox.list', {})).items.length === 2, 'B 有两条同名待办');
  assert.deepEqual((await b.admin.call('inbox.list', {})).items.map(item => item.kind).sort(), ['approval', 'review']);
  const page = { ...await a.browser.page(a.url + '/#/inbox', true, { width: 320, height: 568 }), width: 320 };
  await pairDevice(page, a, '.m-join', 'controller');
  await addHost(page, b, 'controller');
  const home = '.m-inbox-source a[href="#/inbox"], .m-app__link[href="#/inbox"]';
  const back = '.m-inbox-source a[href="#/inbox"]';
  const linkA = '#/threads/' + question;
  const linkB = '#/threads/' + review + '?env=' + b.id;
  const open = async (env, hash) => {
    await page.click('.m-inbox__card[data-environment="' + env + '"] a[href="' + hash + '"]');
    await page.visible(area + ':enabled');
    assert.equal(await page.evaluate(() => location.hash), hash);
    await verifyWidth(page);
  };
  const value = () => page.evaluate(s => document.querySelector(s)?.value, area);
  const checkDiff = async () => {
    await page.click('.m-thread__head a[href="#/review/' + review + '?env=' + b.id + '"]');
    await page.wait(() => document.querySelector('.m-review__diff')?.textContent.includes('only-on-B'), '审查 B 的变更');
    await verifyWidth(page);
    await page.click('.m-review > a[href="' + linkB + '"]');
    await page.visible(area);
  };
  const draftA = '只在 A 中保留';
  const draftB = '来自 B 的草稿\n只送给 B。  ';
  await open(a.id, linkA);
  await page.fill(area, draftA);
  await page.click(home);
  await open(b.id, linkB);
  assert.equal(await value(), '');
  await page.fill(area, draftB);
  await checkDiff();
  assert.equal(await value(), draftB);
  await page.click(back);
  await b.app.remote.close();
  await waitForHost(page, b.id, 'offline', 'connecting');
  await open(a.id, linkA);
  assert.equal(await value(), draftA);
  await page.click(home);
  await b.app.remote.listen();
  await waitForHost(page, b.id, 'online');
  await open(b.id, linkB);
  assert.equal(await value(), draftB, '同一设备重连后保留原环境的未发送输入');

  // 服务端照常执行，只暂缓返回调用结果。切页回来必须能看到同一个未完成的发送。
  const hold = Promise.withResolvers();
  const core = b.app.orchestrator;
  const execute = core.execute.bind(core);
  let attempts = 0;
  core.execute = async command => {
    const result = await execute(command);
    if (command.type === 'thread.send' && command.threadId === review) {
      attempts++;
      await hold.promise;
    }
    return result;
  };
  try {
    await page.click(send);
    await until(() => b.fake.sessions[1]?.received.length === 2, 'B 的驱动收到消息');
    await checkDiff();
    assert.equal(await value(), draftB);
    assert.equal(await page.evaluate(s => document.querySelector(s).disabled, area), true, '回执前无法重复发送');
    await page.click(back);
    await open(a.id, linkA);
    assert.equal(await value(), draftA);
  } finally {
    hold.resolve();
    core.execute = execute;
  }
  await page.click(home);
  await open(b.id, linkB);
  await until(async () => (await value()) === '', '收到确认后清空 B');
  await page.click(back);
  await open(a.id, linkA);
  assert.equal(await value(), draftA, 'B 的回执未影响 A');
  assert.equal(attempts, 1);
  assert.deepEqual(a.fake.sessions[0].received, ['write:ask-question']);
  assert.deepEqual(b.fake.sessions.map(s => s.received), [['write:ask-permission'], ['write:查看变更', 'write:' + draftB.trim()]]);
  return { width: page.width, environments: 2, sameTitle: true, offlineDraft: true, pendingLocked: true, deliveries: attempts };
}

export function linkedDrafts(dist) {
  return withMobileHost({ dist }, host => withSecondHost(host, scenario));
}

if (import.meta.main) console.log(JSON.stringify(await linkedDrafts(process.argv[2])));
