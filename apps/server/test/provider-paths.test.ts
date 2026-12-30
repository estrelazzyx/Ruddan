import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type RpcMethodName, type RpcParams, type RpcResult } from '@marina/contracts';
import { createApp, type App } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { scratch } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';

const owner: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const binary = 'marina-test-agent';
const automatic = { binary, path: null, valid: null };

function fixture(t: TestContext) {
  const tmp = scratch('provider-paths');
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, SHELL: process.env.SHELL };
  let app: App;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      tmp.cleanup();
    }
  });
  // 不启动登录 shell，也不让自动查找命中机器上安装的真实程序。
  process.env.HOME = tmp.dir;
  delete process.env.SHELL;
  process.env.PATH = join(tmp.dir, 'bin');
  function program(folder: string, version: string) {
    const dir = join(tmp.dir, folder);
    mkdirSync(dir);
    const file = join(dir, binary);
    writeFileSync(file, `#!/bin/sh
printf '%s\\n' "$*" >> "$0.calls"
printf '%s\\n' '${version}'
`, { mode: 0o755 });
    return file;
  }
  const fallback = program('bin', 'default 1.0.0');
  const custom = program('自定义 路径', 'custom 2.1.0');
  const start = () => createApp({
    dataDir: tmp.dir, adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [binary], idleReclaim: false,
  });
  app = start();
  const restart = async () => { await app.close(); app = start(); };
  const raw = (method: string, params: unknown, conn = owner) => dispatch(app.ctx, conn, method, params);
  const call = <M extends RpcMethodName>(method: M, params: RpcParams<M>, conn = owner) =>
    raw(method, params, conn) as Promise<RpcResult<M>>;
  const list = () => call('provider.paths', {});
  const set = (path: string | null, expectedPath: string | null, conn = owner) =>
    call('provider.setPath', { binary, path, expectedPath }, conn);
  const discover = async () => (await call('provider.discover', {})).findings;
  const create = async (name: string) => (await call('thread.create', {
    driverId: 'fake', command: [name, '--label', '保留 空格'], cwd: tmp.dir,
  })).thread.command;
  return { dir: tmp.dir, fallback, custom, restart, raw, list, set, discover, create, call };
}

it('FR-INS-08 保存、列出和重启不执行程序，主动发现时只向指定程序查询版本', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.list(), { entries: [automatic] });
  const saved = { entries: [{ binary, path: f.custom, valid: true }] };
  assert.deepEqual(await f.set(f.custom, null), saved);
  await f.restart();
  assert.deepEqual(await f.list(), saved);
  assert.ok(!existsSync(f.custom + '.calls'));
  assert.partialDeepStrictEqual(await f.discover(), [
    { binary, status: 'found', customPath: true, path: f.custom, version: 'custom 2.1.0' },
  ]);
  assert.equal(readFileSync(f.custom + '.calls', 'utf8'), '--version\n');
  assert.ok(!existsSync(f.fallback + '.calls'));
});

it('FR-INS-08 新线程按名称使用覆盖路径，保留参数和显式绝对路径，失效后只在主动清除时恢复自动查找', async t => {
  const f = fixture(t);
  await f.set(f.custom, null);
  assert.deepEqual(await f.create(binary), [f.custom, '--label', '保留 空格']);
  assert.deepEqual(await f.create(f.fallback), [f.fallback, '--label', '保留 空格']);
  rmSync(f.custom);
  assert.deepEqual(await f.list(), { entries: [{ binary, path: f.custom, valid: false }] });
  assert.partialDeepStrictEqual(await f.discover(), [{ binary, status: 'overrideInvalid', path: f.custom }]);
  await assert.rejects(f.create(binary), { code: 'not_found' });
  assert.ok(!existsSync(f.fallback + '.calls'));
  assert.deepEqual(await f.set(null, f.custom), { entries: [automatic] });
  await f.restart();
  assert.deepEqual(await f.list(), { entries: [automatic] });
  assert.partialDeepStrictEqual(await f.discover(), [
    { binary, status: 'found', path: f.fallback, version: 'default 1.0.0' },
  ]);
  assert.deepEqual(await f.create(binary), [f.fallback, '--label', '保留 空格']);
});

it('FR-INS-08 两个窗口对同一旧值提交修改时只有一个成功，旧窗口不能清除新设置', async t => {
  const f = fixture(t);
  const second = { ...owner };
  const outcomes = await Promise.allSettled([f.set(f.custom, null), f.set(f.fallback, null, second)]);
  const failed = outcomes.filter(result => result.status === 'rejected');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.reason.code, 'conflict');
  const winner = outcomes[0]?.status === 'fulfilled' ? f.custom : f.fallback;
  const other = winner === f.custom ? f.fallback : f.custom;
  await f.set(other, winner, second);
  await assert.rejects(f.set(null, winner), { code: 'conflict' });
  assert.deepEqual(await f.list(), { entries: [{ binary, path: other, valid: true }] });
});

it('FR-INS-08 读写均需本机连接及两项作用域，远程会话即便有全部作用域也不能修改或列出路径', async t => {
  const f = fixture(t);
  const saved = await f.set(f.custom, null);
  const denied: Connection[] = [
    { ...owner, scopes: ['provider:read'] },
    { ...owner, scopes: ['settings:write'] },
    { ...owner, sessionId: 'remote' },
    { ...owner, transport: { facts: { loopback: true, tls: false }, source: '127.0.0.1' } },
    { ...owner, restrictToThread: 'guest-thread' },
  ];
  for (const conn of denied) {
    await assert.rejects(f.raw('provider.paths', {}, conn), { code: 'permission_denied' });
    await assert.rejects(f.set(null, f.custom, conn), { code: 'permission_denied' });
  }
  assert.deepEqual(await f.list(), saved);
});

it('FR-INS-08 只接受已知程序、可执行文件的绝对路径和完整的更新条件', async t => {
  const f = fixture(t);
  const plain = join(f.dir, 'plain');
  writeFileSync(plain, 'plain', { mode: 0o600 });
  const valid = { binary, path: f.custom, expectedPath: null };
  await assert.rejects(f.raw('provider.paths', { binary }), { code: 'invalid_params' });
  for (const bad of [
    { ...valid, binary: 'unknown' }, { ...valid, binary: 'unknown', path: null },
    { ...valid, binary: '' }, { ...valid, binary: false },
    { ...valid, extra: true }, { binary, path: f.custom }, { binary, expectedPath: null },
    { ...valid, expectedPath: 1 },
    ...['', relative(process.cwd(), f.custom), join(f.dir, 'missing'), plain, f.dir, f.custom + '\0', 42, [f.custom]]
      .map(path => ({ ...valid, path })),
  ]) {
    await assert.rejects(f.raw('provider.setPath', bad), { code: 'invalid_params' }, JSON.stringify(bad));
  }
  assert.deepEqual(await f.list(), { entries: [automatic] });
  assert.ok(!existsSync(f.custom + '.calls'));
});

it('FR-INS-08 远程自检仅保留自定义来源和版本，路径失效时诊断提示在主机设置中修复', async t => {
  const f = fixture(t);
  await f.set(f.custom, null);
  const remote = { ...owner, transport: { source: 'test', facts: { tls: true, loopback: false } } };
  const report = await f.call('provider.discover', {}, remote);
  assert.deepEqual(report.findings, [
    { binary, status: 'found', path: '…/' + binary, customPath: true, version: '2.1.0', loginState: 'unknown' },
  ]);
  rmSync(f.custom);
  const failed = await f.call('provider.discover', {}, remote);
  assert.deepEqual(failed.findings, [{ binary, status: 'overrideInvalid', path: '…/' + binary }]);
  const diagnostics = await f.call('diagnostics.run', { locale: 'en' });
  const stage = diagnostics.stages.find(item => item.id === 'providers');
  assert.equal(stage?.status, 'failed');
  assert.match(stage?.fix ?? '', /Settings/);
  assert.ok(!JSON.stringify(diagnostics).includes(f.custom));
});
