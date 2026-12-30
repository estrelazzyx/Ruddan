/**
 * 已配对设备的凭据存储（FR-RMT-04、07）：保存、恢复、清除；浏览器存储用不了时退回到内存里并如实说明。
 *
 * 相对路径 import 一律带扩展名。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { browserCredentialStore, asCredential, createCredentialStore, indexedDbBacking, type CredentialBacking, type DeviceCredential } from './device-credential.ts';

const credential = (patch: Partial<DeviceCredential> = {}): DeviceCredential => ({
  environmentId: 'env-1',
  sessionId: 'ses-1',
  token: 'A'.repeat(43),
  publicKey: 'B'.repeat(43),
  device: { id: 'dev-1', name: 'iPhone 上的浏览器', role: 'responder', scopes: ['env:read', 'thread:read', 'thread:write'] },
  key: 'not-a-real-key',
  pairedAt: 1_700_000_000_000,
  ...patch,
});

/** 假的磁盘：一次 createCredentialStore 算一次打开页面。 */
function disk() {
  let stored: unknown = null;
  const backing: CredentialBacking = {
    read: async () => structuredClone(stored),
    write: async (value) => { stored = structuredClone(value); },
    erase: async () => { stored = null; },
  };
  return { backing, peek: () => stored };
}

describe('凭据存储', () => {
  it('保存之后本次打开期间立刻读得到；重新打开页面从存储里恢复', async () => {
    const d = disk();
    const first = createCredentialStore(d.backing);
    assert.equal(await first.load(), null);
    assert.equal(first.persistent, true);
    await first.save(credential());
    assert.deepEqual(await first.load(), credential());
    assert.deepEqual(d.peek(), credential());
    const reopened = createCredentialStore(d.backing);
    assert.deepEqual(await reopened.load(), credential());
    await reopened.clear();
    assert.equal(d.peek(), null);
    assert.equal(await createCredentialStore(d.backing).load(), null);
  });

  it('没有浏览器存储时只在内存里，并说明关掉页面就没了', async () => {
    const store = createCredentialStore(null);
    assert.equal(store.persistent, false);
    await store.save(credential());
    assert.deepEqual(await store.load(), credential());
    await store.clear();
    assert.equal(await store.load(), null);
  });

  it('写不进去：这一次打开期间还能用，但不假装存住了', async () => {
    const store = createCredentialStore({ read: async () => null, write: async () => { throw new Error('quota'); }, erase: async () => undefined });
    assert.equal(store.persistent, true);
    await store.save(credential());
    assert.equal(store.persistent, false);
    assert.deepEqual(await store.load(), credential());
  });

  it('后续保存成功后恢复持久化提示，先前迟到的写入失败不能覆盖它', async () => {
    let failFirst: ((e: Error) => void) | undefined;
    let attempts = 0;
    const store = createCredentialStore({
      read: async () => null, erase: async () => {},
      write: async () => {
        attempts++;
        if (attempts === 1) return new Promise<void>((_, reject) => { failFirst = reject; });
        if (attempts === 2) throw new Error('quota');
      },
    });
    const first = store.save(credential());
    await store.save(credential());
    assert.equal(store.persistent, false);
    const next = credential({ sessionId: 'new' });
    await store.save(next);
    failFirst!(new Error('late'));
    await first;
    assert.equal(store.persistent, true);
    assert.deepEqual(await store.load(), next);
  });

  it('初始读取还没回来就保存了：晚到的读取结果不许把新存的盖掉', async () => {
    let finishRead: (value: unknown) => void = () => undefined;
    const store = createCredentialStore({
      read: () => new Promise((resolve) => { finishRead = resolve; }),
      write: async () => undefined,
      erase: async () => undefined,
    });
    await store.save(credential());
    finishRead(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(await store.load(), credential());
  });

  it('删不掉时报错：不假装取消成功，免得下次打开又自己连回去', async () => {
    let attempts = 0;
    const store = createCredentialStore({ read: async () => credential(), write: async () => undefined, erase: async () => { attempts += 1; throw new Error('locked'); } });
    assert.deepEqual(await store.load(), credential());
    await assert.rejects(store.clear(), /locked/);
    assert.equal(attempts, 2);
    assert.equal(await store.load(), null);
  });

  it('读不出来（存坏了、读的时候出错）都当作没配对过', async () => {
    assert.equal(await createCredentialStore({ read: async () => ({ hello: 'world' }), write: async () => undefined, erase: async () => undefined }).load(), null);
    assert.equal(await createCredentialStore({ read: async () => { throw new Error('broken'); }, write: async () => undefined, erase: async () => undefined }).load(), null);
  });
});

describe('认凭据记录', () => {
  it('只认形状正确的记录', () => {
    assert.deepEqual(asCredential(credential()), credential());
    assert.equal(asCredential(null), null);
    assert.equal(asCredential('x'), null);
    // 令牌的格式不对、角色不认识、缺字段：一律不认。
    assert.equal(asCredential(credential({ token: 'short' })), null);
    assert.equal(asCredential(credential({ device: { ...credential().device, role: 'admin' as never } })), null);
    const missing: Partial<ReturnType<typeof credential>> = { ...credential() };
    delete missing.sessionId;
    assert.equal(asCredential(missing), null);
  });
});

/** 一个不会自己完成的打开请求：由测试决定它成功、失败还是一直挂着。 */
function fakeIndexedDb() {
  const request = {
    onupgradeneeded: null as null | (() => void),
    onsuccess: null as null | (() => void),
    onerror: null as null | (() => void),
    onblocked: null as null | (() => void),
    error: null as unknown,
    result: {} as IDBDatabase,
  };
  const factory = { open: () => request } as unknown as IDBFactory;
  return { factory, request };
}

describe('浏览器存储', () => {
  it('没有 IndexedDB 就是没有', () => {
    assert.equal(indexedDbBacking(undefined), null);
  });

  it('打不开时读写都失败，不挂起也不抛到没人处理的地方', async () => {
    const { factory, request } = fakeIndexedDb();
    const backing = indexedDbBacking(factory)!;
    request.error = new Error('不允许存储');
    request.onerror!();
    await assert.rejects(backing.read(), /不允许存储/);
    await assert.rejects(backing.write({}), /不允许存储/);
    await assert.rejects(backing.erase(), /不允许存储/);
  });

  it('被别的页面占着、或者一直不回来，也按打不开处理', async () => {
    const blocked = fakeIndexedDb();
    const first = indexedDbBacking(blocked.factory)!;
    blocked.request.onblocked!();
    await assert.rejects(first.read(), /另一个页面占着/);

    const hanging = fakeIndexedDb();
    const second = indexedDbBacking(hanging.factory, 10)!;
    await assert.rejects(second.read(), /超时/);
    // 超时之后它才成功：这条连接不能留着占版本。
    let closed = false;
    hanging.request.result = { close: () => { closed = true; } } as unknown as IDBDatabase;
    hanging.request.onsuccess!();
    assert.equal(closed, true);
  });

  it('首次打开超时后，用户配对时重开一次并保存；迟到的旧连接仍关闭', async () => {
    const first = fakeIndexedDb();
    const next = fakeIndexedDb();
    let opens = 0;
    const factory = { open: () => ++opens === 1 ? first.request : next.request } as unknown as IDBFactory;
    const store = createCredentialStore(indexedDbBacking(factory, 10));
    assert.equal(await store.load(), null);
    assert.equal(opens, 1);
    let saved: unknown;
    const save = store.save(credential());
    assert.equal(opens, 2, '不能整页缓存冷启动时的超时结果');
    next.request.result = {
      transaction: () => {
        const tx = {
          objectStore: () => ({ put: (value: unknown) => { saved = value; return {}; } }),
          oncomplete: null as null | (() => void),
        };
        queueMicrotask(() => tx.oncomplete?.());
        return tx;
      },
    } as unknown as IDBDatabase;
    next.request.onsuccess!();
    await save;
    let closed = false;
    first.request.result = { close: () => { closed = true; } } as unknown as IDBDatabase;
    first.request.onsuccess!();
    assert.equal(closed, true);
    assert.equal(store.persistent, true);
    assert.deepEqual(saved, credential());
    assert.deepEqual(await store.load(), credential());
    assert.equal(opens, 2);
  });

  it('刷新时首次打开超时，下一次并发读取可找回已有配对。已清除的记录不能恢复', async () => {
    for (const cleared of [false, true]) {
      const timeout = indexedDbBacking(fakeIndexedDb().factory, 10)!;
      const { backing } = disk();
      await backing.write(credential());
      let reads = 0;
      const store = createCredentialStore({ ...backing, read: () => ++reads === 1 ? timeout.read() : backing.read() });
      assert.equal(await store.load(), null);
      if (cleared) await store.clear();
      const expected = cleared ? null : credential();
      assert.deepEqual(await Promise.all([store.load(), store.load()]), [expected, expected]);
      assert.equal(reads, cleared ? 1 : 2);
    }
  });

  it('已有配对的首次读取超时，下一次读取共用一次重开，不无限尝试', async () => {
    let opens = 0;
    const factory = { open: () => { opens++; return fakeIndexedDb().request; } } as unknown as IDBFactory;
    const store = createCredentialStore(indexedDbBacking(factory, 10));
    assert.equal(await store.load(), null);
    assert.equal(opens, 1);
    assert.deepEqual(await Promise.all([store.load(), store.load()]), [null, null]);
    assert.equal(opens, 2);
    assert.equal(await store.load(), null);
    assert.equal(opens, 2);
  });
});

it('浏览器拒绝读取 indexedDB 属性时依然能在当前页面配对', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    get() { throw new DOMException('Blocked', 'SecurityError'); },
  });
  try {
    const store = browserCredentialStore();
    await store.save(credential());
    assert.equal(store.persistent, false);
    assert.deepEqual(await store.load(), credential());
    assert.equal(await browserCredentialStore().load(), null);
  } finally {
    if (original) Object.defineProperty(globalThis, 'indexedDB', original);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  }
});
