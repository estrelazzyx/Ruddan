/** 通过实际 WebSocket 与 RPC 映射核对 FR-INB-10。所有主机和推送都在临时测试目录。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import type { ThreadWait } from '@marina/contracts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import { createApp } from '../src/app.ts';
import { dispatch } from '../src/rpc.ts';
import { scratch } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';
import { local } from './provider-fixture.ts';

async function fixture(t: TestContext) {
  const tmp = scratch('wait-rpc');
  const fake = new FakeAdapter();
  const app = createApp({ dataDir: tmp.dir, knownBinaries: [], adapters: new Map([['fake', fake]]) });
  const { url } = await app.listen(0);
  const connect = () => createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  const first = connect();
  const second = connect();
  t.after(async () => {
    first.dispose();
    second.dispose();
    try { await app.close(); } finally { tmp.cleanup(); }
  });
  const create = async () => (await first.call('thread.create',
    { driverId: 'fake', command: [process.execPath], cwd: tmp.dir, title: '核对进度' })).thread;
  const a = await create();
  const b = await create();
  const wait = (source: ThreadWait['source'], expectedLastSeq = a.lastSeq) => ({
    threadId: a.id, expectedLastSeq, commandId: randomUUID(), source,
  });
  const get = async () => (await second.call('thread.get', { threadId: a.id })).thread;
  return { first, second, a, b, wait, get, app, fake };
}

it('FR-INB-10、FR-RMT-10 · 从同一主机等待另一条线程，访客看不到依赖标识，不能代替所有者选择目标', async t => {
  const { first, second, a, b, wait, get, app, fake } = await fixture(t);
  const guest = { ...local, restrictToThread: a.id };
  const input = wait({ kind: 'thread', threadId: b.id });
  await assert.rejects(dispatch(app.ctx, guest, 'thread.wait', input), { code: 'permission_denied' });
  await assert.rejects(dispatch(app.ctx, { ...local, scopes: ['thread:read'] }, 'thread.wait', input), { code: 'permission_denied' });
  assert.equal((await first.call('thread.wait', input)).accepted, true);
  assert.equal((await get()).waitingFor?.targetThreadId, b.id);
  assert.equal(first.supports('thread.wait'), true);
  const scoped = await Promise.all([
    dispatch(app.ctx, guest, 'thread.get', { threadId: a.id }),
    dispatch(app.ctx, guest, 'thread.list', {}),
    dispatch(app.ctx, guest, 'thread.history', { threadId: a.id, fromSeq: 1, limit: 100 }),
  ]);
  assert.ok(!JSON.stringify(scoped).includes(b.id));
  await assert.rejects(second.call('thread.send', { threadId: a.id, clientMessageId: 'late', text: '误发' }), { code: 'conflict' });
  assert.equal(fake.sessions.length, 0);
  const seq = (await get()).lastSeq;
  await assert.rejects(second.call('thread.wait', wait(null)), { code: 'conflict' });
  await second.call('thread.wait', wait(null, seq));
  await first.call('thread.wait', input);
  assert.equal((await get()).waitingFor, null, '已消费的旧请求不能恢复已取消的等待');
});

it('FR-INB-10 真正的主机计时器到期时让两个客户端都收到一条提醒，退出后不重新计时', async t => {
  const { first, second, a, wait, get, app, fake } = await fixture(t);
  await second.call('inbox.list', {});
  const changes: number[] = [];
  const off = second.subscribe(event => { if (event.type === 'inbox.changed') changes.push(event.revision); });
  t.after(off);
  const input = wait({ kind: 'timer', dueAt: (await first.call('env.describe', {})).now + 500 });
  await first.call('thread.wait', input);
  await waitFor(() => app.orchestrator.getThread(a.id)?.statusReason === 'wait:timer', '主机设置提醒');
  await waitFor(() => changes.length > 0, '主机到期后推送收件箱变化', 8000);
  const [page1, page2] = await Promise.all([first.call('inbox.list', {}), second.call('inbox.list', {})]);
  assert.equal((await get()).status, 'idle');
  assert.equal(page1.items[0]?.kind, 'waiting');
  assert.deepEqual(page1.items.map(row => row.id), page2.items.map(row => row.id));
  assert.equal(page1.items.length, 1);
  assert.equal(changes.length, 1);
  await first.call('thread.wait', input);
  assert.equal((await get()).waitingFor, null);
  assert.equal(fake.sessions.length, 0);
  await second.call('inbox.dismiss', { itemId: page2.items[0]!.id });
  assert.deepEqual((await first.call('inbox.list', {})).items, []);
});
