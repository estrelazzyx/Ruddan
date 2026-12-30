import test from 'node:test';
import assert from 'node:assert/strict';
import type { SessionInfo } from '@marina/contracts';
import type { Transport, ThreadSummary, TransportEvent } from '../../../lib/transport.ts';
import { activity, chatOrder } from './activity.ts';
import { directoryFor } from './directory.ts';

function fixture() {
  const listeners = new Set<(event: TransportEvent) => void>();
  const calls: { archived: boolean; deliver: (title: string) => void; fail: (error: Error) => void }[] = [];
  const session: SessionInfo = { kind: 'device', id: 'session', deviceId: 'device', guestThreadId: null,
    createdAt: 0, lastActiveAt: 0, idleExpiresAt: 100, revokedAt: null, scopes: ['thread:read'] };
  const transport = {
    session, environmentId: 'A', supports: () => true, supportsTerminal: () => false,
    call(method: string, params: { includeArchived: boolean }) {
      assert.equal(method, 'thread.list');
      return new Promise((resolve, reject) => calls.push({
        archived: params.includeArchived,
        deliver: title => resolve({ threads: [{ id: '1', title }] }),
        fail: reject,
      }));
    },
    subscribe(listener: (event: TransportEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { client: transport as unknown as Transport, session, transport, calls, listeners, emit(event: TransportEvent) {
    for (const listener of listeners) listener(event);
  } };
}

test('侧栏、对话列表和搜索共用一次读取，归档范围单独订阅，最后离开时释放', async () => {
  const { client, calls, listeners } = fixture();
  const list = directoryFor(client);
  assert.equal(list, directoryFor(client));
  const off = [list, directoryFor(client), directoryFor(client)].map(entry => entry.subscribe(() => {}));
  assert.equal(listeners.size, 1);
  assert.equal(calls.length, 1);
  const archive = directoryFor(client, true);
  const leave = archive.subscribe(() => {});
  assert.deepEqual(calls.map(c => c.archived), [false, true]);
  calls[0]!.deliver('进行中');
  calls[1]!.deliver('归档');
  await Promise.resolve();
  assert.equal(list.read().data?.threads[0]?.title, '进行中');
  assert.equal(archive.read().data?.threads[0]?.title, '归档');
  leave();
  off[0]!();
  assert.equal(listeners.size, 1);
  off[1]!();
  off[2]!();
  assert.equal(listeners.size, 0);
  assert.equal(list.read().data, null);
});

test('连续事件与重连只追加一次刷新，最后一个订阅者离开就取消计时', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, calls, emit } = fixture();
  const entry = directoryFor(client);
  const off = entry.subscribe(() => {});
  const change = () => emit({ type: 'thread.changed', threadId: '1' });
  for (let i = 0; i < 200; i++) change();
  t.mock.timers.tick(200);
  emit({ type: 'connection.health', state: 'online', detail: null });
  entry.reload();
  assert.equal(calls.length, 1);
  calls[0]!.deliver('准备');
  await Promise.resolve();
  assert.equal(calls.length, 2);
  calls[1]!.deliver('完成');
  await Promise.resolve();
  assert.equal(entry.read().data?.threads[0]?.title, '完成');
  change();
  off();
  t.mock.timers.tick(500);
  assert.equal(calls.length, 2);
});

test('刷新失败后可重试，已卸载页面的迟到响应不会覆盖新结果', async () => {
  const { client, calls } = fixture();
  const entry = directoryFor(client);
  entry.subscribe(() => {})();
  const off = entry.subscribe(() => {});
  calls[1]!.fail(new Error('断开'));
  await Promise.resolve();
  assert.equal(entry.read().error?.message, '断开');
  entry.reload();
  calls[2]!.deliver('最新');
  await Promise.resolve();
  calls[0]!.deliver('旧数据');
  await Promise.resolve();
  assert.equal(entry.read().data?.threads[0]?.title, '最新');
  assert.equal(entry.read().error, null);
  off();
});

test('同名线程按环境、会话和授权隔离，撤销后不再暴露旧结果', async () => {
  const { client, transport, session, emit, calls } = fixture();
  const entry = directoryFor(client);
  const off = entry.subscribe(() => {});
  calls[0]!.deliver('A 的对话');
  await Promise.resolve();
  assert.equal(entry.read().data?.threads[0]?.title, 'A 的对话');
  assert.notEqual(entry, directoryFor(fixture().client));
  entry.reload();
  transport.environmentId = 'B';
  const next = directoryFor(client);
  assert.notEqual(entry, next);
  assert.equal(entry.read().data, null);
  const leave = next.subscribe(() => {});
  calls[2]!.deliver('B 的对话');
  calls[1]!.deliver('迟到的 A');
  await Promise.resolve();
  assert.equal(next.read().data?.threads[0]?.title, 'B 的对话');
  session.revokedAt = 1;
  emit({ type: 'connection.health', state: 'online', detail: null });
  assert.equal(next.read().data, null);
  session.id = 'other';
  session.revokedAt = null;
  const replacement = directoryFor(client);
  assert.notEqual(next, replacement);
  session.scopes = [];
  assert.notEqual(replacement, directoryFor(client));
  off();
  leave();
});

test('置顶不改变进行中、待处理、归档三个状态的优先级', () => {
  const running = { isArchived: false, openInboxCount: 0, status: 'running', statusReason: null,
    isPinned: true, updatedAt: 1 } as ThreadSummary;
  assert.equal(activity(running), 'working');
  assert.equal(activity({ ...running, status: 'idle', statusReason: 'verify:running' }), 'working');
  assert.equal(activity({ ...running, status: 'idle', statusReason: 'background:running' }), 'working');
  assert.equal(activity({ ...running, openInboxCount: 1 }), 'needsAction');
  assert.equal(activity({ ...running, status: 'failed' }), 'needsAction');
  assert.equal(activity({ ...running, isArchived: true, openInboxCount: 2 }), 'archivedBadge');
  assert.ok(chatOrder(running, { ...running, isPinned: false, updatedAt: 20 }) < 0);
});
