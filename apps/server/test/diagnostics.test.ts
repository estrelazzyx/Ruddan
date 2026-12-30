import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type DiagnosticsReport, type DiscoveryReport } from '@marina/contracts';
import { generateDeviceKeyPair } from '@marina/remote-auth';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { scratch } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';

const owner: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const time = Date.UTC(2026, 10, 21, 8);
const discovery: DiscoveryReport = {
  findings: [
    { binary: 'agent', path: '/PRIVATE/agent', status: 'found', loginState: 'unknown', version: 'tool 1.3.4 PRIVATE' },
    { binary: 'second', path: '/PRIVATE/second', status: 'notOnServicePath' },
    { binary: 'other', status: 'notInstalled' },
  ],
  shellPath: '/PRIVATE/bin', servicePath: '/PRIVATE/bin', checkedAt: time,
};

async function fixture(t: TestContext) {
  const tmp = scratch('diagnostics');
  const app = createApp({ dataDir: tmp.dir, knownBinaries: [], adapters: new Map([['fake', new FakeAdapter()]]) });
  const { url } = await app.listen(0);
  const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  t.after(async () => { client.dispose(); try { await app.close(); } finally { tmp.cleanup(); } });
  const state = { ...app.ctx.getStatus(), now: time };
  app.ctx.getStatus = () => state;
  app.ctx.discover = async () => discovery;
  const run = (params: unknown = {}, conn = owner) => dispatch(app.ctx, conn, 'diagnostics.run', params) as Promise<DiagnosticsReport>;
  const create = async () => (await client.call('thread.create', { driverId: 'fake', cwd: tmp.dir, command: [process.execPath] })).thread.id;
  const device = () => {
    const { code } = app.auth.createPairingCode({ issuer: { kind: 'local' }, role: 'controller' });
    const facts = { loopback: true, tls: false };
    const { session } = app.auth.redeemPairingCode({ code, device: { name: 'test', publicKey: generateDeviceKeyPair().publicKey },
      facts, source: '127.0.0.1' });
    return { ...owner, scopes: session!.scopes, sessionId: session!.id, transport: { facts, source: '127.0.0.1' } };
  };
  return { app, state, client, run, create, device };
}

it('FR-OPS-04/09 真实本机 RPC 返回阶段与版本信息，不把关闭的网关或本机免配对当成失败', async t => {
  const f = await fixture(t);
  const report = await f.client.call('diagnostics.run', { clientTime: time });
  assert.equal(report.generatedAt, time);
  assert.deepEqual(report.stages.map(s => [s.id, s.status]), [
    ['host', 'ok'], ['service', 'ok'], ['lan', 'skipped'], ['dns', 'skipped'],
    ['clock', 'ok'], ['creds', 'skipped'], ['providers', 'ok'],
  ]);
  assert.equal(report.stages.every(s => s.fix === null), true);
  assert.deepEqual(report.providers[0], { binary: 'agent', path: '…/agent', version: '1.3.4', status: 'found', loginState: 'unknown' });
  assert.deepEqual(report.recentErrors, []);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
  assert.equal((await f.run()).stages.find(s => s.id === 'clock')?.status, 'skipped');
});

it('FR-OPS-09 网关监听失败时先给出端口冲突修复，监听成功不能断言其他设备可达', async t => {
  const f = await fixture(t);
  f.state.networkAccess = true;
  const report = await f.run({ clientTime: time - 300_001 });
  const fail = report.stages.filter(s => s.status === 'failed');
  assert.deepEqual(fail.map(s => s.id), ['lan', 'clock']);
  assert.match(fail[0]!.fix!, /端口/);
  assert.match(fail[1]!.fix!, /自动校时/);
  f.state.remote = { port: 1234, urls: ['PRIVATE'] };
  const recovered = await f.run({ clientTime: time + 300_000, locale: 'en' });
  assert.equal(recovered.stages.find(s => s.id === 'lan')?.status, 'unknown');
  assert.equal(recovered.stages.find(s => s.id === 'clock')?.status, 'ok');
  assert.doesNotMatch(JSON.stringify(recovered), /PRIVATE|[一-龥]/);
});

it('FR-OPS-09 远程会话对端有效才报告认证正常，未确认 DNS 不猜原因，诊断等待中吊销会话不返回结果', async t => {
  const f = await fixture(t);
  const conn = f.device();
  const report = await f.run({}, conn);
  assert.equal(report.stages.find(s => s.id === 'creds')?.status, 'ok');
  assert.equal(report.stages.find(s => s.id === 'lan')?.status, 'ok');
  assert.equal(report.stages.find(s => s.id === 'dns')?.status, 'unknown');
  f.app.ctx.discover = async () => { f.app.auth.revokeSession(conn.sessionId); return discovery; };
  await assert.rejects(f.run({}, conn), { code: 'unauthorized' });
  await assert.rejects(f.run({}, conn), { code: 'unauthorized' });
});

it('FR-OPS-04 最近错误限制七天 20 条，只回传分类，工具参数、输出和程序错误原文都不返回', async t => {
  const f = await fixture(t);
  const id = await f.create();
  const recent = () => f.run({ clientTime: time });
  const raw = 'PRIVATE /Users/PRIVATE/Desktop/example credentials=PRIVATE';
  f.app.orchestrator.store.transaction(tx => {
    tx.appendEvent(id, { type: 'error', message: raw }, time - 7 * 86_400_000 - 1);
    tx.appendEvent(id, { type: 'text.delta', text: raw }, time - 70);
    tx.appendEvent(id, { type: 'error', message: 'ENOSPC ' + raw }, time - 50);
    tx.appendEvent(id, { type: 'tool.result', callId: raw, ok: true, summary: raw, durationMs: 1, outputPreview: raw }, time - 42);
    tx.appendEvent(id, { type: 'tool.result', callId: raw, ok: false, summary: raw, durationMs: 0, outputPreview: raw }, time - 40);
    tx.appendEvent(id, { type: 'session.exited', signal: null, exitCode: 0 }, time - 36);
    tx.appendEvent(id, { type: 'message.delivery', state: 'failed', detail: raw, messageId: raw }, time - 30);
    tx.appendEvent(id, { type: 'turn.end', turnId: raw, reason: 'error' }, time - 20);
    tx.appendEvent(id, { type: 'error', message: raw }, time + 5);
  });
  const errors = (await recent()).recentErrors;
  assert.deepEqual(errors.map(e => time - e.at), [20, 30, 40, 50]);
  assert.match(errors[3]!.message, /存储/);
  assert.doesNotMatch(JSON.stringify(errors), /PRIVATE|Desktop|credentials/);
  f.app.orchestrator.store.transaction(tx => {
    for (let i = 1; i < 30; i++) tx.appendEvent(id, { type: 'error', message: raw }, time - i);
  });
  assert.equal((await recent()).recentErrors.length, 20);
  const limited = await f.run({}, { ...owner, scopes: ['env:read'] });
  assert.deepEqual(limited.recentErrors, []);
  assert.deepEqual(limited.providers, []);
  assert.equal(limited.stages.at(-1)?.status, 'skipped');
});

it('FR-OPS-04/09 只接受时间与语言，访客与无权限设备不触发发现，程序检查失败仍有修复动作', async t => {
  const f = await fixture(t);
  let calls = 0;
  f.app.ctx.discover = async () => { calls++; throw new Error('PRIVATE'); };
  for (const p of [null, { locale: 'bad' }, { clientTime: 1.4 }, { clientTime: -1 }, { host: 'other' }, { port: 22 }]) {
    await assert.rejects(f.run(p), { code: 'invalid_params' });
  }
  await assert.rejects(f.run({}, { ...owner, restrictToThread: 'one' }), { code: 'permission_denied' });
  await assert.rejects(f.run({}, { ...owner, scopes: ['thread:read'] }), { code: 'permission_denied' });
  assert.equal(calls, 0);
  const report = await f.run({ locale: 'en' });
  assert.equal(report.stages.at(-1)?.status, 'failed');
  assert.match(report.stages.at(-1)?.fix!, /permissions/);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
  f.app.ctx.discover = async () => ({ ...discovery, findings: [{ binary: 'other', status: 'notInstalled' }] });
  assert.match((await f.run()).stages.at(-1)?.fix ?? '', /PATH/);
});
