import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import type { Transport } from '../../lib/transport.ts';
import { disablePush, enablePush, registrationId } from './push.ts';

function browser(t: TestContext, options: {
  existing?: boolean; registered?: boolean; denied?: boolean; offline?: boolean; noStorage?: boolean;
  key?: number[]; noKeys?: boolean;
} = {}) {
  const steps: string[] = [];
  const storage = new Map<string, string>();
  function install(name: string, value: unknown) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  install('window', { dispatchEvent() { steps.push('changed'); } });
  install('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem(key: string, value: string) {
      if (options.noStorage) throw new Error('storage disabled');
      storage.set(key, value);
    },
    removeItem(key: string) { storage.delete(key); },
  });
  install('Notification', {
    permission: 'default',
    async requestPermission() { steps.push('permission'); return options.denied ? 'denied' : 'granted'; },
  });
  const sub = {
    endpoint: 'https://push.example.invalid/test',
    expirationTime: null,
    options: { applicationServerKey: Uint8Array.from(options.key ?? [1, 2, 3]).buffer },
    toJSON: () => options.noKeys ? {} : { keys: { auth: 'secret', p256dh: 'browser-key' } },
    async unsubscribe() { steps.push('browser.off'); return true; },
  };
  let current = options.existing ? sub : null;
  const registration = { active: true, pushManager: {
    async getSubscription() { return current; },
    async subscribe(input: PushSubscriptionOptionsInit) {
      assert.deepEqual(input, { userVisibleOnly: true, applicationServerKey: Uint8Array.from([1, 2, 3]) });
      steps.push('browser.on');
      current = sub;
      return sub;
    },
  } };
  install('navigator', { serviceWorker: {
    async register(path: string) { assert.equal(path, '/marina-sw.js'); steps.push('worker'); return registration; },
    async getRegistration() { return registration; },
  } });
  const transport = {
    session: { deviceId: 'device' },
    async call(name: string, input: unknown) {
      steps.push(name);
      if (name === 'push.subscribe') {
        assert.deepEqual(input, { endpoint: sub.endpoint, keys: sub.toJSON().keys, expiresAt: null, applicationServerKey: 'AQID' });
        if (options.offline) throw new Error('offline');
        return { id: 'record', created: !options.registered };
      }
      assert.equal(name, 'push.unsubscribe');
      assert.deepEqual(input, { id: 'record' });
      return {};
    },
  } as unknown as Transport;
  return { steps, storage, transport, enable: () => enablePush(transport, 'AQID', false) };
}

it('FR-NTF-02 订阅仅在浏览器保存主机编号，取消时先让主机停止发送', async t => {
  const h = browser(t);
  assert.deepEqual(h.steps, []);
  await h.enable();
  assert.deepEqual(h.steps, ['permission', 'worker', 'browser.on', 'push.subscribe', 'changed']);
  assert.deepEqual([...h.storage], [['marina.push.id.device', 'record']]);
  assert.equal(registrationId(h.transport), 'record');
  await disablePush(h.transport, 'record');
  assert.equal(registrationId(h.transport), undefined);
  assert.deepEqual(h.steps.slice(-3), ['push.unsubscribe', 'changed', 'browser.off']);
});

it('FR-NTF-02 拒绝通知权限时不安装后台服务，不登记订阅', async t => {
  const h = browser(t, { denied: true });
  await assert.rejects(h.enable(), /允许通知/);
  assert.deepEqual(h.steps, ['permission']);
});

it('FR-NTF-02 主机密钥轮换后更新浏览器订阅', async t => {
  const h = browser(t, { existing: true, key: [3, 2, 1] });
  await h.enable();
  assert.deepEqual(h.steps.slice(2), ['browser.off', 'browser.on', 'push.subscribe', 'changed']);
});

it('FR-NTF-02 主机不可达或浏览器缺少密钥时回滚新订阅', async t => {
  const h = browser(t, { offline: true });
  await assert.rejects(h.enable(), /offline/);
  assert.deepEqual(h.steps.slice(2), ['browser.on', 'push.subscribe', 'browser.off']);
  const missing = browser(t, { noKeys: true });
  await assert.rejects(missing.enable(), /订阅密钥/);
  assert.deepEqual(missing.steps.slice(2), ['browser.on', 'browser.off']);
});

for (const existing of [false, true]) {
  it('FR-NTF-02 本地存储失败时清理新建的主机记录，浏览器已有订阅 ' + existing, async t => {
    const h = browser(t, { existing, noStorage: true });
    await assert.rejects(h.enable(), /保存订阅编号/);
    assert.deepEqual(h.steps.slice(2), existing
      ? ['push.subscribe', 'push.unsubscribe']
      : ['browser.on', 'push.subscribe', 'push.unsubscribe', 'browser.off']);
    assert.equal(registrationId(h.transport), undefined);
  });
}
it('FR-NTF-02 复用已有订阅时，保存编号失败不会删除其他页面的订阅', async t => {
  const h = browser(t, { existing: true, registered: true, noStorage: true });
  await assert.rejects(h.enable(), /保存订阅编号/);
  assert.deepEqual(h.steps.slice(2), ['push.subscribe']);
});
