import assert from 'node:assert/strict';
import { it } from 'node:test';
import { waitFor } from '../../../server/test/helpers.ts';
import { notificationFixture } from '../../../server/test/notification-fixture.ts';
import { browserConnection, pairBrowser } from './browser-pair.ts';
import { createCredentialStore } from './device-credential.ts';

it('FR-NTF-01/09/11 已配对浏览器关闭后审批到达模拟推送服务，重连可核对，撤销后不再发', async () => {
  const f = await notificationFixture();
  let device: ReturnType<typeof browserConnection> | undefined;
  try {
    // fixture 只监听回环，临时设置与主机预览完全隔离。
    const patch = { networkAccess: true };
    let confirmToken: string | undefined;
    await assert.rejects(f.client.call('settings.update', { patch }), e => {
      const error = e as { code: string; data?: { confirmToken: string } };
      confirmToken = error.data?.confirmToken;
      return error.code === 'confirmation_required' && !!confirmToken;
    });
    await f.client.call('settings.update', { patch, confirmToken });
    await waitFor(() => !!f.app.remote.address, '测试网关启动');
    const address = 'ws://127.0.0.1:' + f.app.remote.address!.port + '/rpc';
    const host = await f.client.call('env.describe', {});
    const grant = await f.client.call('env.pair.create', { role: 'responder' });
    const store = createCredentialStore(null);
    assert.equal(await pairBrowser(address, host, store, grant.code, '模拟手机'), null);
    const credential = await store.load();
    assert.ok(credential);
    const open = async () => {
      let ready = false;
      const client = browserConnection(address, store, value => { ready = value.state === 'ready' && value.remote; });
      device = client;
      client.connect();
      await waitFor(() => ready, '设备建立连接', 12000);
      return client;
    };
    const first = await open();
    const status = await first.call('push.status', {});
    assert.equal(status.canManage, false);
    assert.equal(status.host, undefined);
    assert.equal(status.applicationServerKey, f.sub('phone').applicationServerKey);
    const { id } = await first.call('push.subscribe', f.sub('phone'));
    first.dispose();
    const threadId = await f.create('第一项');
    await f.send(threadId, 'ask-permission');
    await waitFor(() => f.service.requests.length === 1, '关闭页面后仍能发给模拟网关');
    const notice = await f.content(0);
    assert.equal(notice.target.threadId, threadId);
    assert.equal(notice.kind, 'approval');
    const again = await open();
    assert.equal((await again.call('push.status', { id })).registered, true);
    const { records } = await again.call('notification.list', { alertsOnly: true });
    assert.equal(records.length, 1);
    assert.equal(records[0]!.itemId, notice.target.itemId);
    await again.call('notification.ack', { ids: [records[0]!.id] });
    assert.equal((await f.client.call('inbox.list', {})).items[0]!.id, notice.target.itemId);
    assert.equal((await f.client.call('notification.list', {})).records[0]!.state, 'acknowledged');
    await f.client.call('session.revokeDevice', { deviceId: credential.device.id });
    await waitFor(() => !f.secrets.has(id), '撤销后移除凭据');
    await f.send(await f.create(), 'ask-question');
    await f.notices.engine.flush();
    assert.equal(f.service.requests.length, 1);
  } finally { device?.dispose(); await f.close(); }
});
