import assert from 'node:assert/strict';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type HistoryProvider, type UsageChange, type UsageSummary } from '@marina/contracts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import type { HistoryOptions, HistoryResult } from '../src/usage/history.ts';
import type { UsageServices } from '../src/usage/index.ts';
import { scratch } from '../src/workspace/test-helpers.ts';
import { FAKE_CAPABILITIES, FakeAdapter } from './fake-adapter.ts';

const DAY = 86_400_000;
const owner: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const grant = (provider: HistoryProvider, allowed = true): UsageChange => ({ kind: 'history', provider, allowed });
const empty = { records: [], skipped: 0, truncated: false, files: 0, missing: false };

async function host(t: TestContext, opts: UsageServices = {}) {
  const tmp = scratch('usage-service');
  class MeterAdapter extends FakeAdapter {
    override readonly capabilities = { ...FAKE_CAPABILITIES, supportsModelSelection: true };
  }
  const boot = async () => {
    const app = createApp({ dataDir: tmp.dir, knownBinaries: [], adapters: new Map([['fake', new MeterAdapter()]]),
      usageServices: { home: join(tmp.dir, 'isolated'), ...opts } });
    const { url } = await app.listen(0);
    const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    return { app, client, close: async () => { client.dispose(); await app.close(); } };
  };
  let server = await boot();
  t.after(async () => { try { await server.close(); } finally { tmp.cleanup(); } });
  return {
    get app() { return server.app; },
    get core() { return server.app.orchestrator; },
    get client() { return server.client; },
    async restart() { await server.close(); server = await boot(); },
    async thread(model?: string) {
      return (await server.client.call('thread.create', { driverId: 'fake', cwd: tmp.dir, command: [process.execPath], model })).thread.id;
    },
    change: (change: UsageChange) => server.client.call('usage.configure', { change }),
    report: (days?: number, source: 'marina' | 'history' = 'marina') => server.client.call('usage.summary', { days, source }),
    read: (days?: number) => server.client.call('usage.summary', { days, source: 'history' }),
    rpc: (conn: Connection, name: string, params: unknown) => dispatch(server.app.ctx, conn, name, params),
  };
}

it('FR-USE-02 默认不扫描，逐个授权，重启后保留选择，汇总不泄露会话和路径', async t => {
  const reads: HistoryOptions[] = [];
  const f = await host(t, { readHistory: async opts => {
    reads.push(opts);
    if (opts.provider === 'claude') throw new Error('PRIVATE-ERROR-SHOULD-NOT-LEAK');
    return { ...empty, files: 1, records: [
      { model: 'gpt-5.2', inputTokens: 20, outputTokens: 10, sessionId: 'PRIVATE-SESSION', at: opts.since },
      { model: 'gpt-5.2', inputTokens: 88, outputTokens: 85, at: opts.since - 1 },
      { model: 'gpt-5.2', inputTokens: 45, outputTokens: 95, at: opts.until + 1 },
    ] };
  } });
  assert.deepEqual(await f.client.call('usage.settings', {}), { history: { codex: null, claude: null }, retentionDays: 92, prices: [] });
  assert.deepEqual((await f.read()).scans, []);
  await f.change(grant('claude', false));
  await f.change(grant('codex'));
  await f.restart();
  assert.deepEqual((await f.client.call('usage.settings', {})).history, { codex: true, claude: false });
  assert.equal((await f.report()).byProvider.length, 0);
  assert.equal(reads.length, 0);
  const h = await f.read(7);
  assert.deepEqual(reads.map(r => r.provider), ['codex']);
  assert.equal(reads[0]!.until - reads[0]!.since, 7 * DAY);
  assert.equal(h.byProvider[0]?.inputTokens, 20);
  assert.equal(h.source, 'history');
  assert.ok(!JSON.stringify(h).includes(reads[0]!.home));
  await f.change(grant('claude'));
  const both = await f.read();
  assert.equal(both.truncated, true);
  assert.equal(both.scans?.[1]?.skipped, 1);
  assert.doesNotMatch(JSON.stringify(both), /PRIVATE/);
  await f.change(grant('codex', false));
  assert.deepEqual((await f.read()).byProvider, []);
  assert.deepEqual(reads.map(r => r.provider), ['codex', 'codex', 'claude', 'claude']);
});

it('FR-USE-02 并发复用同一轮扫描，撤回即中止，不返回迟到结果或继续读取下一提供方', async t => {
  const calls: HistoryOptions[] = [];
  let finish!: (value: HistoryResult) => void;
  const pending = new Promise<HistoryResult>(resolve => { finish = resolve; });
  const f = await host(t, { readHistory: o => { calls.push(o); return pending; } });
  await f.change(grant('codex'));
  await f.change(grant('claude'));
  const report = () => f.rpc(owner, 'usage.summary', { source: 'history', days: 30 });
  const first = assert.rejects(report(), { code: 'conflict' });
  const second = assert.rejects(report(), { code: 'conflict' });
  assert.equal(calls.length, 1);
  await f.change(grant('codex', false));
  assert.equal(calls[0]!.signal.aborted, true);
  finish({ ...empty, files: 1, records: [{ at: Date.now(), model: 'gpt-5', inputTokens: 99, outputTokens: 1 }] });
  await Promise.all([first, second]);
  assert.equal(calls.length, 1);
});

it('FR-USE-03 访客不能读取环境汇总，远端和权限不足的本机不能查看或改变授权、单价及历史', async t => {
  let count = 0;
  const f = await host(t, { readHistory: async () => { count++; return empty; } });
  await f.change(grant('codex'));
  const guest = { ...owner, restrictToThread: 'one' };
  const remote = { ...owner, sessionId: 'remote' };
  const transport = { ...owner, transport: { facts: { loopback: true, tls: false }, source: '127.0.0.1' } };
  const denied = { code: 'permission_denied' };
  for (const conn of [guest, remote, transport, { ...owner, scopes: [] }, { ...owner, scopes: ['provider:read'] as const }]) {
    await assert.rejects(f.rpc(conn, 'usage.settings', {}), denied);
    await assert.rejects(f.rpc(conn, 'usage.configure', { change: grant('claude') }), denied);
    await assert.rejects(f.rpc(conn, 'usage.summary', { source: 'history' }), denied);
  }
  await assert.rejects(f.rpc(guest, 'usage.summary', {}), denied);
  await assert.rejects(f.rpc({ ...owner, scopes: [] }, 'usage.summary', {}), denied);
  assert.equal((await f.rpc(remote, 'usage.summary', {}) as UsageSummary).source, 'marina');
  assert.equal(count, 0);
});

it('FR-USE-03 只接受有限的参数，禁止指定扫描路径、无效单价、未知提供方及非法天数', async t => {
  const f = await host(t);
  const pricing = { kind: 'price', provider: 'codex', model: 'gpt-5', price: { input: 1, output: 2 } };
  const invalid = { code: 'invalid_params' };
  for (const change of [
    null, { ...grant('codex'), allowed: 'true' }, { ...grant('codex'), provider: 'other' }, { ...grant('codex'), home: '/invalid' },
    { kind: 'retention' }, { kind: 'retention', days: 0 }, { kind: 'retention', days: 366 },
    { ...pricing, model: 'unknown' }, { ...pricing, provider: 'unknown' }, { ...pricing, model: '../private' },
    { ...pricing, price: { input: 1, output: -1 } }, { ...pricing, price: { input: 0, output: Infinity } },
    { ...pricing, price: { input: 0, output: 2, cached: '0' } }, { ...pricing, price: { input: 0, output: 2, cacheWrite: 1_000_001 } },
  ]) await assert.rejects(f.rpc(owner, 'usage.configure', { change }), invalid);
  for (const p of [{ source: 'history', path: 'bad' }, { days: 0 }, { days: 366 }, { days: 1.5 }, { days: '30' }, { source: 'other' }]) {
    await assert.rejects(f.rpc(owner, 'usage.summary', p), invalid);
  }
  assert.deepEqual((await f.client.call('usage.settings', {})).prices, []);
});

it('FR-USE-01/05 当轮模型快照优先，自定义价不串模型，重启仍有效，清除后恢复未定价', async t => {
  const f = await host(t);
  const id = await f.thread('first');
  f.core.recordProviderEvent(id, { type: 'usage', inputTokens: 100, outputTokens: 30, cachedTokens: 10, cacheWriteTokens: 20, contextUsedPct: 57 });
  f.core.store.transaction(tx => tx.setThreadModel(id, 'second'));
  f.core.recordProviderEvent(id, { type: 'usage', inputTokens: 21, outputTokens: 12 });
  f.core.recordProviderEvent(id, { type: 'usage', model: 'reported', inputTokens: 5, outputTokens: 2 });
  const initial = (await f.report()).byProvider;
  assert.deepEqual(initial.map(row => row.model), ['first', 'second', 'reported']);
  assert.equal(initial[0]!.contextUsedPct, 57);
  assert.equal(initial[0]!.estCostUsd, null);
  const key = { kind: 'price' as const, provider: 'fake', model: 'first' };
  await f.change({ ...key, price: { input: 2, output: 10, cached: 1, cacheWrite: 4 } });
  await f.restart();
  const [a,b] = (await f.report()).byProvider;
  assert.equal(a?.priceSource, 'custom');
  assert.equal(a?.estCostUsd, (70 * 2 + 30 * 10 + 10 + 20 * 4) / 1e6);
  assert.equal(b?.estCostUsd, null);
  await f.change({ ...key, price: null });
  assert.equal((await f.report()).byProvider[0]?.priceSource, 'unknown');
});

it('FR-PRV-08 同一线程切换身份后，历史用量与额度窗口仍归原提供方', async t => {
  const f = await host(t);
  const id = await f.thread('first');
  const report = (n: number) => {
    f.core.recordProviderEvent(id, { type: 'usage', inputTokens: n, outputTokens: 1 });
    f.core.recordProviderEvent(id, { type: 'usage.limits',
      primary: { usedPercent: n, resetsAt: Date.now() + DAY, windowDurationMins: 300 }, secondary: null });
  };
  const change = f.core.store.db.raw.prepare('UPDATE threads SET driver_id=?, provider_instance_id=?, model=? WHERE id=?');
  report(3);
  change.run('codex', 'work', 'second', id);
  report(7);
  change.run('codex', 'personal', 'second', id);
  report(11);
  await f.restart();
  const summary = await f.report();
  assert.deepEqual(summary.byProvider.map(row => [row.label, row.model, row.inputTokens]).sort(), [
    ['codex · personal', 'second', 11], ['codex · work', 'second', 7], ['fake', 'first', 3],
  ]);
  assert.deepEqual(summary.limits.map(row => [row.label, row.usedPct]).sort(), [
    ['codex · personal · 5h', 11], ['codex · work · 5h', 7], ['fake · 5h', 3],
  ]);
});

it('FR-USE-01 兼容旧事件，首次切换前未知的模型不能套用最后选中的型号', async t => {
  const f = await host(t);
  const id = await f.thread('last');
  const usage = { type: 'usage' as const, inputTokens: 4, outputTokens: 1, contextUsedPct: null };
  const switchTo = (model: string) => ({ type: 'user.message' as const, messageId: model, text: 'PRIVATE', model, followUp: 'send' as const });
  f.core.commit(id, [usage, switchTo('first'), usage, switchTo('last'), usage]);
  const rows = (await f.report()).byProvider;
  assert.deepEqual(rows.map(row => row.model).sort(), ['first', 'last', 'unknown']);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});

it('FR-USE-04 账号快照不进共享线程，多个线程只取最新窗口，重启可用，过期自动隐藏', async t => {
  let now = Date.now();
  const f = await host(t, { now: () => now });
  const a = await f.thread();
  const b = await f.thread();
  const report = (usedPercent: number) => ({ type: 'usage.limits' as const,
    primary: { usedPercent, resetsAt: now + 2000, windowDurationMins: 300 }, secondary: null });
  f.core.recordProviderEvent(a, report(42));
  now += 2;
  f.core.recordProviderEvent(b, report(75));
  assert.ok(!f.core.readEvents(a, 1, 40).some(e => e.payload.type === 'usage.limits'));
  await f.restart();
  assert.deepEqual((await f.report()).limits, [{ label: 'fake · 5h', usedPct: 75, resetAt: now + 2000 }]);
  now += 2000;
  assert.deepEqual((await f.report()).limits, []);
});

it('FR-USE-06 默认 92 天，缩短并延长后不复活已清理索引，保留原对话，授权历史也受周期限制', async t => {
  const now = Date.now();
  let span = 0;
  const f = await host(t, { now: () => now, readHistory: async ({ since, until }) => { span = until - since; return empty; } });
  const id = await f.thread();
  f.core.store.transaction(tx => {
    for (const age of [0, 7, 8, 92, 93]) tx.appendEvent(id, {
      type: 'usage', model: 'm', inputTokens: 10, outputTokens: 2, contextUsedPct: null,
    }, now - age * DAY);
  });
  assert.equal((await f.report(365)).byProvider[0]?.inputTokens, 40);
  await f.change({ kind: 'retention', days: 7 });
  assert.equal((await f.report(30)).byProvider[0]?.inputTokens, 20);
  await f.restart();
  assert.equal((await f.report(30)).retentionDays, 7);
  await f.change(grant('claude'));
  await f.read(365);
  assert.equal(span, 7 * DAY);
  await f.change({ kind: 'retention', days: 365 });
  assert.equal((await f.report(365)).byProvider[0]?.inputTokens, 20);
  assert.equal(f.core.readEvents(id, 1, 100).filter(e => e.payload.type === 'usage').length, 5);
});

it('FR-USE-09 逐次绑定真实会话标识，只有授权、读取完整且成功对齐的本机历史才提示偏差', async t => {
  const sessionId = '00000000-0000-4000-8000-000000000001';
  let partial = false;
  const f = await host(t, { readHistory: async o => ({
    ...empty, files: 1, truncated: partial,
    records: [{ sessionId, at: o.until, model: 'gpt-5.4', inputTokens: 100, outputTokens: 30 }],
  }) });
  const id = await f.thread();
  // 用合成适配器建空闲线程，再把投影标为被测驱动，不运行官方程序。
  f.core.store.db.raw.prepare("UPDATE threads SET driver_id='codex' WHERE id=?").run(id);
  f.core.recordProviderEvent(id, { type: 'session.ready', sessionId });
  f.core.recordProviderEvent(id, { type: 'usage', model: 'gpt-5.4', inputTokens: 123, outputTokens: 30 });
  f.core.recordProviderEvent(id, { type: 'session.ready', sessionId: '00000000-0000-4000-8000-000000000002' });
  f.core.recordProviderEvent(id, { type: 'usage', model: 'gpt-5.4', inputTokens: 500, outputTokens: 400 });
  assert.equal((await f.read()).drift, undefined);
  await f.change(grant('codex'));
  assert.equal((await f.report()).drift, undefined);
  const checked = await f.read();
  assert.deepEqual(checked.drift, [{ provider: 'codex', model: 'gpt-5.4', metric: 'input', marinaTokens: 123, historyTokens: 100 }]);
  assert.ok(!JSON.stringify(checked).includes(sessionId));
  partial = true;
  assert.equal((await f.read()).drift, undefined);
  await f.change(grant('codex', false));
  assert.deepEqual((await f.read()).byProvider, []);
});
