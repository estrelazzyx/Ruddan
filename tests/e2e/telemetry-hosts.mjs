// 使用 Ruddan 已有的回环主机和浏览器测试辅助模块。所有临时文件由 withMobileHost 在退出时清理。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeRepo, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { browserConnection, pairBrowser } from '../../apps/web/src/lib/browser-pair.ts';
import { createCredentialStore } from '../../apps/web/src/lib/device-credential.ts';
import { until } from './chrome.mjs';
import { addHost, createThread, waitForHost } from './cross-environment-inbox.mjs';

export async function withPairedClient({ admin, app }, access, action) {
  const url = 'ws://127.0.0.1:' + app.remote.address.port + '/rpc';
  const store = createCredentialStore(null);
  const host = await admin.call('env.describe', {});
  const grant = await admin.call('env.pair.create', access);
  assert.equal(await pairBrowser(url, host, store, grant.code, '临时配对端'), null);
  let ready = false;
  const client = browserConnection(url, store, result => { ready = result.state === 'ready' && result.remote; });
  try {
    client.connect();
    await until(() => ready, '临时配对客户端已连接');
    await action(client);
  } finally { client.dispose(); }
}

const get = host => host.admin.call('telemetry.export', {});
const configure = (host, item, enabled) => host.admin.call('telemetry.configure', { item, enabled });
const empty = { schemaVersion: 1 };

export async function verifyHostCounts(a, b) {
  await configure(a, 'usageCounts', true);
  assert.deepEqual(await get(b), empty);
  await configure(b, 'featureUsage', true);
  await createThread(a, 'private-a', 'ask-question');
  const approval = await createThread(b, 'private-b', 'ask-permission');
  const repo = makeRepo(b.directory, 'private-project');
  await createThread(b, 'private-c', 'done', repo);
  write(join(repo, 'src/a.js'), 'console.log(12)\n');
  const page = { ...await a.browser.page(a.local.url + '/#/inbox', true), width: 375 };
  await addHost(page, b);
  const cards = () => page.evaluate(() => document.querySelectorAll('.m-inbox__card').length);
  const fromA = { ...empty, usageCounts: { threadsCreated: 1, turnsStarted: 1 } };
  const fromB = { ...empty, featureUsage: { approvalsRequested: 1, questionsAsked: 0, checkpointsSaved: 0 } };
  const compare = async () => {
    assert.deepEqual(await get(a), fromA);
    assert.deepEqual(await get(b), fromB);
  };
  await compare();
  await page.click('.m-request--approval .m-request__options button:first-child:enabled');
  await until(async () => await cards() === 2, '只移除 B 的审批');
  assert.deepEqual(b.fake.sessions[0].received, ['write:ask-permission', 'respond:req-1-1:allow']);
  await b.app.remote.close();
  await waitForHost(page, b.id, 'offline', 'connecting');
  await b.app.remote.listen();
  await waitForHost(page, b.id, 'online');
  await compare();
  await configure(b, 'featureUsage', false);
  await configure(b, 'usageCounts', true);
  assert.deepEqual(await get(b), { ...empty, usageCounts: { threadsCreated: 0, turnsStarted: 0 } });

  await withPairedClient(b, { role: 'controller' }, async paired => {
    // 审批通过只解除阻塞，模拟提供方尚未结束原回合。排队本身不算开始下一轮。
    await paired.call('thread.send', { threadId: approval, text: 'ask-question', clientMessageId: 'peer-test', followUp: 'queue' });
    assert.deepEqual(await get(b), { ...empty, usageCounts: { threadsCreated: 0, turnsStarted: 0 } });
    assert.equal(b.fake.sessions[0].received.length, 2);
    b.fake.sessions[0].finishTurn();
    await until(async () => await cards() === 3, '配对端发起的新回合在来源主机产生一条提问');
    assert.deepEqual(await get(a), fromA);
    assert.deepEqual(await get(b), { ...empty, usageCounts: { threadsCreated: 0, turnsStarted: 1 } });
    await assert.rejects(paired.call('telemetry.export', {}), { code: 'permission_denied' });
    await configure(a, 'usageCounts', false);
    assert.deepEqual(await get(a), empty);
    assert.deepEqual(await get(b), { ...empty, usageCounts: { threadsCreated: 0, turnsStarted: 1 } });
    await configure(b, 'usageCounts', false);
    assert.deepEqual(await get(b), empty);
  });
  return { hosts: 2, threads: 3, inboxItems: [3, 2, 3], sourceA: fromA, sourceB: fromB, reconnectRecounted: false,
    approvalReplies: 1, queuedNotCounted: true, onlyBCountedPairedTurn: true, remoteExportDenied: true, separateDeletion: true };
}
