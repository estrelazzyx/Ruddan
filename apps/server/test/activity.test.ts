import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type ActivityCursor, type ActivityQuery, type ThreadEventPayload } from '@marina/contracts';
import { guestAuthenticate } from '../../web/src/lib/guest-auth.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { openDb, scratch } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';

const owner: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const hidden = 'PRIVATE-ACTIVITY-TEST';
const call = (callId: string, name = 'Read', input: string | null = null) =>
  ({ type: 'tool.call' as const, callId, name, summary: hidden + '-summary', input });
const result = (callId: string, ok = true, durationMs: number | null = null) =>
  ({ type: 'tool.result' as const, callId, ok, durationMs, summary: hidden + '-result', outputPreview: hidden + '-output' });

async function fixture(t: TestContext) {
  const tmp = scratch('activity');
  const app = createApp({ dataDir: tmp.dir, knownBinaries: [], adapters: new Map([['fake', new FakeAdapter()]]),
    remoteBind: '127.0.0.1', remotePort: 0, idleReclaim: false });
  const { url } = await app.listen(0);
  const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  t.after(async () => { client.dispose(); try { await app.close(); } finally { tmp.cleanup(); } });
  const core = app.orchestrator;
  const thread = async (title: string) => (await client.call('thread.create', {
    title, driverId: 'fake', command: [process.execPath], cwd: tmp.dir,
  })).thread.id;
  // 指定事件时间，覆盖同毫秒事件与毫秒差，不依赖计时器或机器速度。
  const put = (threadId: string, at: number, payload: ThreadEventPayload) =>
    core.store.transaction(tx => tx.appendEvent(threadId, payload, at)).seq;
  const list = (params: ActivityQuery = {}) => client.call('activity.list', params);
  const rpc = (params: unknown, conn = owner) => dispatch(app.ctx, conn, 'activity.list', params);
  return { app, core, client, thread, put, list, rpc };
}

it('FR-OPS-05 本机协议按工具的调用时刻排序，上报耗时优先，零毫秒也有效', async t => {
  const f = await fixture(t);
  const id = await f.thread('接口检查');
  assert.deepEqual(await f.list(), { items: [], next: null });
  assert.ok(f.client.supports('activity.list'));
  const now = Date.now() - 10_000;
  const a = f.put(id, now, call('a', 'command', 'npm test'));
  const b = f.put(id, now + 10, call('b'));
  f.put(id, now + 115, result('b', false));
  f.put(id, now + 980, result('a', true, 0));
  f.core.recordProviderEvent(id, call('c', 'Bash', JSON.stringify({ command: 'git status', cwd: hidden })));
  f.core.recordProviderEvent(id, result('c', true, 27));
  const page = await f.list();
  assert.equal(page.next, null);
  assert.deepEqual(page.items.map(entry => [entry.name, entry.kind, entry.command, entry.status, entry.durationMs, entry.durationSource]), [
    ['Bash', 'command', 'git status', 'ok', 27, 'reported'],
    ['Read', 'tool', null, 'failed', 105, 'observed'],
    ['command', 'command', 'npm test', 'ok', 0, 'reported'],
  ]);
  assert.ok(page.items.every(entry => entry.threadId === id && entry.threadTitle === '接口检查'));
  assert.deepEqual(page.items.slice(1).map(entry => [entry.at, entry.seq]), [[now + 10, b], [now, a]]);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE-ACTIVITY-TEST/);
});

it('FR-OPS-05 结果只属于同一线程中对应的调用，重用编号不会把后续结果补给漏报的步骤', async t => {
  const f = await fixture(t);
  const id = await f.thread('编译');
  const other = await f.thread('打包');
  const at = Date.now() - 1000;
  f.put(id, at, result('orphan'));
  f.put(id, at + 1, call('shared', 'First'));
  f.put(other, at + 2, call('shared', 'Other'));
  f.put(other, at + 3, result('shared', false, 1));
  f.put(id, at + 4, result('shared', true, -1));
  f.put(id, at + 5, call('shared', 'Missing'));
  f.put(id, at + 6, { type: 'turn.end', turnId: 'first-turn', reason: 'completed' });
  f.put(id, at + 7, { type: 'turn.started', turnId: 'second-turn' });
  f.put(id, at + 8, call('shared', 'Later'));
  f.put(id, at + 9, result('shared', false, 6));
  f.core.commit(id, [call('busy', 'Busy')], { state: 'running', reason: 'turn-started' });
  const rows = (await f.list()).items;
  assert.deepEqual(rows.map(r => [r.name, r.status, r.durationMs, r.durationSource]), [
    ['Busy', 'pending', null, null],
    ['Later', 'failed', 6, 'reported'],
    ['Missing', 'unknown', null, null],
    ['Other', 'failed', 1, 'reported'],
    ['First', 'ok', 3, 'observed'],
  ]);
  f.core.commit(id, [{ type: 'turn.end', turnId: 'second-turn', reason: 'stopped' }], { state: 'idle', reason: 'turn:stopped' });
  assert.equal((await f.list({ threadId: id, limit: 1 })).items[0]?.status, 'unknown');
});

it('FR-OPS-05 过滤按调用开始时间，默认每页 30 条。同毫秒多线程翻页稳定，新活动不挤掉旧项', async t => {
  const f = await fixture(t);
  const a = await f.thread('A');
  const b = await f.thread('B');
  const at = Date.now() - 500;
  f.put(a, at - 1, call('old', 'shell', JSON.stringify({ command: 'npm run build' })));
  for (let n = 0; n < 36; n++) {
    f.put(n % 2 ? b : a, at, n % 3 ? call('tool-' + n, 'Read') : call('cmd-' + n, 'command', 'git status'));
  }
  f.put(a, at + 20, result('old'));
  assert.equal((await f.list()).items.length, 30);
  const all = await f.list({ limit: 100 });
  assert.equal(all.items.length, 37);
  assert.equal(all.items.at(-1)?.command, 'npm run build');
  assert.equal(new Set(all.items.map(row => row.threadId + '/' + row.seq)).size, 37);
  assert.equal((await f.list({ since: at, kind: 'command' })).items.length, 12);
  assert.equal((await f.list({ since: at, kind: 'tool', threadId: a })).items.length, 12);
  assert.deepEqual(await f.list({ since: at + 1 }), { items: [], next: null });
  const first = await f.list({ limit: 7 });
  f.put(b, at + 100, call('new'));
  const seen = [...first.items];
  let next = first.next;
  while (next) {
    const { at, threadId, seq } = seen.at(-1)!;
    assert.deepEqual(next, { at, threadId, seq });
    const page = await f.list({ limit: 7, before: next });
    assert.ok(page.items.length > 0 && page.items.length <= 7);
    seen.push(...page.items);
    assert.ok(seen.length <= all.items.length);
    next = page.next;
  }
  assert.deepEqual(seen, all.items);
});

it('FR-OPS-05、SEC-03 仅展示命令，隐藏令牌、地址凭据、无关参数、正文、命令输出及启动信息', async t => {
  const f = await fixture(t);
  const id = await f.thread('隐私测试 /Users/' + hidden + '/repo');
  const input = JSON.stringify({ command: 'git fetch https://example:' + hidden + '@example.invalid/repo', text: hidden });
  f.core.recordProviderEvent(id, call(hidden + '-id', 'Bash', input));
  f.core.recordProviderEvent(id, result(hidden + '-id'));
  f.core.recordProviderEvent(id, call('read', 'Read', JSON.stringify({ command: 'npm test', body: hidden })));
  f.core.recordProviderEvent(id, { type: 'text.delta', text: hidden });
  f.core.recordProviderEvent(id, { type: 'output', data: new TextEncoder().encode(hidden) });
  const token = 'sk-' + 'z'.repeat(24);
  f.core.recordProviderEvent(id, call('cli', 'command', 'echo ' + token));
  const page = await f.list();
  assert.equal(page.items.length, 3);
  assert.equal(page.items.find(r => r.name === 'Read')?.command, null);
  assert.equal(page.items.filter(r => r.kind === 'command').length, 2);
  assert.equal((await f.list({ kind: 'tool' })).items[0]?.name, 'Read');
  const data = JSON.stringify(page);
  assert.ok(!data.includes(token) && !data.includes(hidden) && !data.includes(process.execPath));
  assert.doesNotMatch(data, /outputPreview|callId|"input"|"summary"/);
});

it('FR-OPS-05、RMT-10 访客通过真实回环网关只能查询共享线程，省略线程标识时自动收窄范围', async t => {
  const f = await fixture(t);
  const shared = await f.thread('已分享');
  const other = await f.thread(hidden);
  const at = Date.now() - 100;
  f.put(shared, at, call('s1'));
  f.put(shared, at + 1, call('s2'));
  const seq = f.put(other, at + 2, call('private', hidden));
  const { port } = await f.app.remote.listen();
  const grant = await f.client.call('guest.create', { threadId: shared });
  const guest = createLiveTransport({ url: 'ws://127.0.0.1:' + port + '/rpc', authenticate: guestAuthenticate(grant.token) });
  try {
    const page = await guest.call('activity.list', { limit: 1 });
    assert.equal(guest.session?.kind, 'guest');
    assert.equal(page.items[0]?.threadId, shared);
    assert.ok(page.next && page.next.threadId === shared);
    const last = await guest.call('activity.list', { threadId: shared, before: page.next });
    assert.equal(last.items.length, 1);
    assert.equal(last.items[0]?.threadId, shared);
    assert.equal(last.next, null);
    assert.ok(!JSON.stringify([page, last]).includes(hidden));
    const denied = (e: unknown) => e instanceof Error && 'code' in e && (e.code === 'permission_denied' || e.code === 'unauthorized');
    await assert.rejects(guest.call('activity.list', { threadId: other }), denied);
    await assert.rejects(guest.call('activity.list', { before: { threadId: other, at: at + 2, seq } }), denied);
  } finally { guest.dispose(); }
});

it('FR-OPS-05 拒绝缺少读取权限的调用、非法筛选条件与残缺游标', async t => {
  const f = await fixture(t);
  await assert.rejects(f.rpc({}, { ...owner, scopes: ['env:read'] }), { code: 'permission_denied' });
  const cursor: ActivityCursor = { at: 100, threadId: 'thread', seq: 1 };
  for (const bad of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { since: -1 }, { since: 'today' }, { kind: 'text' },
    { threadId: '' }, { before: null }, { before: { at: 100 } }, { before: { ...cursor, at: -1 } },
    { before: { ...cursor, seq: 0 } }, { before: { ...cursor, threadId: '' } }, { before: { ...cursor, extra: 1 } },
    { before: cursor, threadId: 'different' }, { includeRaw: true }]) {
    await assert.rejects(f.rpc(bad), { code: 'invalid_params' }, JSON.stringify(bad));
  }
});

it('FR-OPS-05 首次打开旧库回填已有调用，重启不重复，时间回拨不产生负耗时', async t => {
  const tmp = scratch('activity-upgrade');
  t.after(() => tmp.cleanup());
  const db = openDb(tmp.dir);
  try {
    db.migrate();
    // 旧库只有原始线程事件，没有活动投影。旧版命令可能只有摘要。
    const rows = [
      { ...call('old', 'command'), summary: 'git status' }, { type: 'text.delta', text: hidden },
      result('old'), call('backwards'), result('backwards', false),
    ];
    db.raw.prepare('INSERT INTO streams(id,last_seq) VALUES(?,?)').run('old', rows.length);
    db.raw.prepare(`INSERT INTO threads(id,title,driver_id,command,cwd,state,created_at,updated_at)
      VALUES('old','旧项目','fake',?,?,'idle',1,100)`).run(JSON.stringify([process.execPath]), tmp.dir);
    const append = db.raw.prepare("INSERT INTO events(stream_id,seq,at,payload) VALUES('old',?,?,?)");
    rows.forEach((row, i) => append.run(i + 1, i === 4 ? 2 : 10 * (i + 1), JSON.stringify(row)));
  } finally { db.close(); }

  for (let round = 0; round < 2; round++) {
    const app = createApp({ dataDir: tmp.dir, knownBinaries: [], adapters: new Map([['fake', new FakeAdapter()]]) });
    const { url } = await app.listen(0);
    const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    try {
      const report = await client.call('activity.list', {});
      assert.deepEqual(report.items.map(e => [e.seq, e.command, e.status, e.durationMs, e.durationSource]), [
        [4, null, 'failed', null, null],
        [1, 'git status', 'ok', 20, 'observed'],
      ]);
      assert.equal(report.next, null);
      assert.throws(() => app.orchestrator.store.transaction(tx => {
        tx.appendEvent('old', call('rolled-back'), 100);
        throw new Error('模拟事务回滚');
      }), /模拟事务回滚/);
      assert.deepEqual(await client.call('activity.list', {}), report);
    } finally { client.dispose(); await app.close(); }
  }
});
