import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { asCredential, createFileCredentialStore, createMemoryCredentialStore, type RemoteCredential } from './index.ts';
import { ConnectError } from './types.ts';

const credential = (patch: Partial<RemoteCredential> = {}): RemoteCredential => ({
  environmentId: 'env-1',
  token: 't'.repeat(43),
  publicKey: 'pub',
  privateKey: 'priv',
  sessionId: 'sess-1',
  minTransport: 'loopback',
  deviceId: 'dev-1',
  deviceName: '我的手机',
  createdAt: 1_700,
  ...patch,
});

const pending = (environmentId = 'env-1') => ({
  environmentId,
  pendingToken: 'pending-token',
  publicKey: 'pub',
  privateKey: 'priv',
  deviceName: '我的手机',
  createdAt: 1_700,
});

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const tempPath = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'marina-connect-'));
  directories.push(directory);
  return join(directory, 'credentials.json');
};

describe('凭据库：按环境存，重新配对就覆盖', () => {
  it('内存实现的基本行为', () => {
    const store = createMemoryCredentialStore();
    assert.equal(store.get('env-1'), null);
    store.savePending(pending());
    assert.ok(store.loadPending('env-1') !== null);
    store.put(credential());
    assert.deepEqual(store.get('env-1'), credential());
    assert.equal(store.loadPending('env-1'), null, '配对成功：认领凭据作废');
    assert.deepEqual(store.list(), ['env-1']);
    store.put(credential({ token: 'new'.padEnd(43, 'x'), sessionId: 'sess-2' }));
    assert.equal(store.get('env-1')?.sessionId, 'sess-2');
    assert.equal(store.get('env-1')?.token.startsWith('new'), true);
    assert.equal(store.delete('env-1'), true);
    assert.equal(store.delete('env-1'), false);
    assert.deepEqual(store.list(), []);
  });

  it('文件实现：写进去、读回来、重新配对覆盖；文件里没有别的字段', () => {
    const path = tempPath();
    const store = createFileCredentialStore(path);
    store.put(credential());
    store.savePending(pending('env-2'));
    const again = createFileCredentialStore(path);
    assert.deepEqual(again.get('env-1'), credential());
    assert.deepEqual(again.loadPending('env-2'), pending('env-2'));
    assert.deepEqual(again.list(), ['env-1'], 'list 只列配对完成的；等审批的不算配好了');
    again.put(credential({ token: 'second'.padEnd(43, 'y') }));
    assert.equal(createFileCredentialStore(path).get('env-1')?.token.startsWith('second'), true);
    const text = readFileSync(path, 'utf8');
    assert.equal(text.includes('second'), true);
    assert.equal(text.includes('t'.repeat(43)), false, '旧令牌没有留在文件里');
    again.delete('env-1');
    assert.equal(createFileCredentialStore(path).get('env-1'), null);
    assert.equal(createFileCredentialStore(path).loadPending('env-2') !== null, true, '别的环境的认领凭据还在');
  });

  it('文件实现：只有本人可读写（0600）；别人放开过的权限读的时候顺手收紧', () => {
    const path = tempPath();
    const store = createFileCredentialStore(path);
    store.put(credential());
    assert.equal(statSync(path).mode & 0o077, 0, '组与其他用户没有任何权限');
    chmodSync(path, 0o666);
    statSync(path);
    assert.notEqual(statSync(path).mode & 0o077, 0);
    createFileCredentialStore(path).get('env-1');
    assert.equal(statSync(path).mode & 0o077, 0, '收紧回 0600');
  });

  it('文件实现：读不懂的文件不覆盖，报 storage；写的时候不留临时文件', () => {
    const path = tempPath();
    writeFileSync(path, '{ 不是 JSON', 'utf8');
    const broken = createFileCredentialStore(path);
    assert.throws(() => broken.get('env-1'), (error: unknown) => error instanceof ConnectError && error.code === 'storage' && error.permanent);
    assert.throws(() => broken.put(credential()), (error: unknown) => error instanceof ConnectError && error.code === 'storage');
    assert.equal(readFileSync(path, 'utf8'), '{ 不是 JSON', '原文件原样留着');

    writeFileSync(path, JSON.stringify({ format: 'marina-credentials', version: 99, credentials: [], pending: [] }), 'utf8');
    assert.throws(() => createFileCredentialStore(path).list(), /第 99 版/);

    writeFileSync(path, JSON.stringify({ format: 'marina-credentials', version: 1, credentials: [{ environmentId: 'env-1' }], pending: [] }), 'utf8');
    assert.throws(() => createFileCredentialStore(path).list(), /残缺/);

    const good = tempPath();
    const store = createFileCredentialStore(good);
    store.put(credential());
    store.put(credential({ environmentId: 'env-2' }));
    assert.deepEqual(readdirSync(join(good, '..')).filter((name) => name.includes('.tmp-')), []);
  });

  it('读回来的凭据要合法：缺字段的不认', () => {
    assert.equal(asCredential(null), null);
    assert.equal(asCredential({ ...credential(), token: '' }), null);
    assert.equal(asCredential({ ...credential(), minTransport: 'carrier-pigeon' }), null);
    assert.equal(asCredential({ ...credential(), createdAt: 'yesterday' })?.createdAt, 0, '时间不对就当 0，别为这个把一条好凭据扔了');
  });
});
