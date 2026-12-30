import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { WebSocket } from 'ws';

it('FR-ORG-05 / FR-ORG-07 · 空库先完成迁移，未配置时聊天和本机订阅不加载后台服务，首次保存可通知两个窗口', async t => {
  const loaded = new Set<string>();
  const hook = registerHooks({ load(url, context, next) {
    if (url.endsWith('/im/service.ts')) loaded.add('im');
    if (url.endsWith('/triggers/service.ts')) loaded.add('trigger');
    return next(url, context);
  } });
  t.after(() => hook.deregister());
  const { triggerHost } = await import('./trigger-fixture.ts');
  const { local } = await import('./provider-fixture.ts');
  const { waitFor } = await import('./helpers.ts');
  const { f, save } = await triggerHost(t);
  const db = f.app.orchestrator.store.db.raw;
  assert.equal(db.prepare("SELECT COUNT(*) n FROM schema_modules WHERE name IN ('im-bots','triggers','trigger_flows')").get()?.n, 3);
  const { url } = await f.app.listen(0);
  const clients = [0, 1].map(() => {
    const socket = new WebSocket(url.replace('http:', 'ws:') + '/rpc');
    const events: string[] = [];
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.method === 'hello') events.push('hello');
      if (frame.method === 'event') events.push(frame.params.type);
    });
    return { socket, events };
  });
  try {
    await waitFor(() => clients.every(c => c.events.includes('hello')), '两个本机窗口握手');
    await f.create();
    await f.call('provider.instanceSettings', {});
    const paired = { ...local, sessionId: 'paired' };
    await assert.rejects(f.call('im.list', {}, paired), { code: 'permission_denied' });
    await assert.rejects(f.call('trigger.list', {}, paired), { code: 'permission_denied' });
    assert.deepEqual([...loaded], []);
    await save();
    await waitFor(() => clients.every(c => c.events.includes('trigger.changed')), '首次定时任务通知');
    assert.deepEqual([...loaded], ['trigger']);
    await f.call('im.save', {
      commandId: randomUUID(),
      binding: { name: '本机测试', platform: 'telegram', environmentId: f.app.getStatus().environmentId, projectId: f.repo,
        driverId: 'claude', chatIds: ['3'], senderIds: ['1'], approverIds: ['2'], enabled: false, privacy: false, locale: 'zh' },
      credentials: { secret: 'mock_header_123456', botToken: '8675309:mock_bot_123456' },
    });
    await waitFor(() => clients.every(c => c.events.includes('im.changed')), '首次机器人通知');
    assert.deepEqual([...loaded], ['trigger', 'im']);
    for (const { events } of clients) {
      assert.equal(events.filter(type => type === 'trigger.changed').length, 1);
      assert.equal(events.filter(type => type === 'im.changed').length, 1);
    }
  } finally {
    for (const { socket } of clients) socket.terminate();
  }
});

it('FR-ORG-05 · 重启先恢复已启用的定时任务，不需要打开设置页或建立连接', async t => {
  const { triggerHost, minute } = await import('./trigger-fixture.ts');
  const { waitFor } = await import('./helpers.ts');
  const { f, clock, save, set } = await triggerHost(t);
  await set(await save(), true);
  await f.restart();
  await waitFor(() => clock.alarms.size === 1, '恢复闹钟');
  clock.advance(minute);
  await waitFor(() => f.claude.sessions.length === 1, '定时任务自动启动');
  assert.equal(f.claude.sessions.length, 1);
});

it('FR-ORG-06 · 关机时仍能到达的回调返回暂不可用，不重新启动服务', async t => {
  const { createApp } = await import('../src/app.ts');
  const { scratch } = await import('../src/workspace/test-helpers.ts');
  const root = scratch('late-callback');
  const app = createApp({ dataDir: root.dir, adapters: new Map(), knownBinaries: [] });
  const { url } = await app.listen(0);
  const { waitFor } = await import('./helpers.ts');
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  const close = app.ctx.autoMerge.close.bind(app.ctx.autoMerge);
  t.mock.method(app.ctx.autoMerge, 'close', async () => {
    started = true;
    await pending;
    return close();
  });
  const stopping = app.close();
  try {
    await waitFor(() => started, '暂停关闭本机监听');
    for (const route of ['im', 'hooks']) {
      const res = await fetch(url + '/api/' + route + '/' + randomUUID(), { method: 'POST', body: '{}' });
      assert.equal(res.status, 503);
      assert.equal(await res.text(), '');
    }
  } finally {
    release();
    try { await stopping; } finally { root.cleanup(); }
  }
});
