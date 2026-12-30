import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemoryTransport, type InboxEntry } from '../../lib/transport.ts';
import { createSeedWorld } from '../../lib/stub/world.ts';
import { inEnvironment } from '../../lib/router.ts';
import { aggregate, filterInbox, projectName, type Source } from './aggregate.ts';
import { savedHost } from './linked-hosts.ts';
import { inboxListing } from './stub.ts';

const now = 1_700_000_000_000;
const world = createSeedWorld(now);
const listing = inboxListing(world, now);
const client = createMemoryTransport({}, world);
const row = (id: string, patch: Partial<InboxEntry> = {}): InboxEntry =>
  ({ ...listing.items[0]!, id, environmentId: 'A', ...patch });
function source(id: string, items: InboxEntry[], overrides: Partial<Source> = {}): Source {
  return { id, name: '同名环境', client, linked: id !== 'A', online: true,
    reload() {}, received: now, data: { ...listing, items }, ...overrides };
}

test('卡片保留路径末尾的项目名，支持不同主机的路径和文件系统根目录', () => {
  assert.equal(projectName('/主机/项目名称/'), '项目名称');
  assert.equal(projectName('/folder/a\\b'), 'a\\b');
  assert.equal(projectName('C:\\dev\\Ruddan\\'), 'Ruddan');
  assert.equal(projectName('\\\\host\\share\\repo'), 'repo');
  assert.equal(projectName('C:\\'), 'C:\\');
  assert.equal(projectName('/'), '/');
});

test('同一来源去重并忽略不属于该环境的记录，跨环境相同 ID 可以分别处理', () => {
  const a = row('same');
  const b = row('same', { environmentId: 'B' });
  const sources = [source('A', [a, a, b]), source('B', [b, b]), source('C', [], { data: null })];
  const all = aggregate(sources, new Set());
  assert.deepEqual(all.map(r => r.item), [a, b]);
  assert.equal(all[1]?.source, sources[1]);
  const handled = new Set([all[0]!.key]);
  assert.deepEqual(aggregate(sources, handled).map(r => r.item), [b]);
  assert.deepEqual(aggregate([sources[1]!, sources[0]!], new Set()), all);
});

test('重配同一环境后不沿用旧会话的已处理状态', () => {
  const session = { id: 'first', kind: 'device' as const, deviceId: 'd', guestThreadId: null,
    scopes: [], createdAt: now, lastActiveAt: now, idleExpiresAt: now + 60_000, revokedAt: null };
  const first = source('B', [row('1', { environmentId: 'B' })], { client: { ...client, session } });
  const handled = new Set(aggregate([first], new Set()).map(r => r.key));
  assert.equal(aggregate([first], handled).length, 0);
  const second = { ...first, client: { ...client, session: { ...session, id: 'next' } } };
  assert.equal(aggregate([second], handled).length, 1);
});

test('按风险、接收时刻减去等待时长排序，离线快照不改变其他环境的排序', () => {
  const a = source('A', [row('failed', { kind: 'failed' }), row('A', { waitedMs: 300, createdAt: now + 10000 })],
    { received: now - 1000, online: false });
  const b = source('B', [row('B', { environmentId: 'B', waitedMs: 1100, createdAt: now - 10000 }),
    row('review', { environmentId: 'B', kind: 'review', waitedMs: 99999 })]);
  const rows = aggregate([b, a], new Set());
  assert.deepEqual(rows.map(r => r.item.id), ['A', 'B', 'failed', 'review']);
  assert.equal(rows[0]?.source.online, false);
  assert.equal(rows[1]?.source.online, true);
});

test('环境、项目、类型叠加筛选后，数量与稍后处理到期一致', () => {
  const rows = aggregate([source('A', [row('1', { projectRoot: '/x' }), row('2', { projectRoot: '/y' })]),
    source('B', [row('3', { environmentId: 'B', projectRoot: '/x', kind: 'question' }),
      row('4', { environmentId: 'B', projectRoot: '/x', snoozedUntil: now + 1 })])], new Set());
  const hidden = filterInbox(rows, now, 'B', '/x', 'all', false);
  assert.deepEqual([hidden.total, hidden.counts.question, hidden.counts.approval, hidden.snoozed], [1, 1, 0, 1]);
  const visible = filterInbox(rows, now, 'B', '/x', 'approval', true);
  assert.equal(visible.total, 2);
  assert.deepEqual(visible.items.map(r => r.item.id), ['4']);
  const awake = filterInbox(rows, now + 1, '', '/x', 'all', false);
  assert.deepEqual([awake.total, awake.snoozed], [3, 0]);
  assert.equal(filterInbox(rows, now, 'missing', '', 'all', true).total, 0);
  const mixed = aggregate([source('A', [row('5', { projectRoot: null }), row('6', { projectRoot: '/x' })])], new Set());
  assert.deepEqual(filterInbox(mixed, now, '', null, 'all', true).items.map(r => r.item.id), ['5']);
});

test('从通知定位时只临时展示同来源的目标，不展开其他暂缓项或增加当前计数', () => {
  const rows = aggregate([
    source('A', [row('same', { snoozedUntil: now + 5000 })]),
    source('B', [row('same', { environmentId: 'B', kind: 'approval', snoozedUntil: now + 5000 }),
      row('next', { environmentId: 'B', snoozedUntil: now + 9000 }),
      row('active', { environmentId: 'B', kind: 'question' })]),
  ], new Set());
  const focused = rows.find(r => r.source.id === 'B' && r.item.id === 'same')!;
  const open = filterInbox(rows, now, '', '', 'all', false, focused.key);
  assert.deepEqual(open.items.filter(r => r.item.id !== 'active'), [focused]);
  assert.equal(open.counts.question, 1);
  assert.equal(open.total, 1);
  assert.equal(open.snoozed, 3);
  assert.equal(open.hidden, 2);
  assert.equal(open.counts.approval, 0);
  assert.deepEqual(filterInbox(rows, now, 'A', '', 'all', false, focused.key).items, []);
  assert.deepEqual(filterInbox(rows, now, '', '', 'question', false, focused.key).items.map(r => r.item.id), ['active']);
  assert.deepEqual(filterInbox(rows, now, '', '', 'all', false).items.map(r => r.item.id), ['active']);
  const expanded = filterInbox(rows, now, '', '', 'all', true, focused.key);
  assert.equal(expanded.items.length, 4);
  assert.equal(expanded.hidden, 0);
  const awake = filterInbox(rows, now + 5000, '', '', 'all', false, focused.key);
  assert.equal(awake.total, 3);
  assert.equal(awake.items.filter(r => r.key === focused.key).length, 1);
});

test('跨环境按各自主机时间稍后处理，离线时沿用最后一次时间，旧主机兼容绝对时间', () => {
  const rows = aggregate([120_000, -120_000, 0].map((offset, i) => {
    const id = ['A', 'B', 'C'][i]!;
    const item = row('same', { environmentId: id, snoozedUntil: now + offset + 60_000 });
    const data: typeof listing = { ...listing, items: [item], asOf: now + offset };
    if (id === 'C') delete data.asOf;
    return source(id, [item], { online: id !== 'B', data });
  }), new Set());
  assert.deepEqual(rows.map(r => r.hostOffsetMs), [120_000, -120_000, 0]);
  for (const r of rows) {
    assert.equal(r.localSnoozedUntil, now + 60_000);
    assert.equal(r.item.snoozedUntil, now + r.hostOffsetMs + 60_000);
  }
  assert.equal(filterInbox(rows, now + 59_999, '', '', 'all', false).snoozed, 3);
  assert.equal(filterInbox(rows, now + 60_000, '', '', 'all', false).total, 3);
});

test('跨环境详情保留审查参数，返回列表只显示该环境，其他页面不受影响', () => {
  assert.equal(inEnvironment('/review/123?source=branch&base=abc', 'B'), '/review/123?source=branch&base=abc&env=B');
  assert.equal(inEnvironment('#/threads/123?env=wrong', 'B'), '#/threads/123?env=B');
  assert.equal(inEnvironment('/threads', 'B'), '/inbox?env=B');
  assert.equal(inEnvironment('/settings', 'B'), '/settings');
  assert.equal(inEnvironment('/threads/123', null), '/threads/123');
});

test('恢复保存的环境时规范化地址，跳过主机自身和残缺的记录', () => {
  const primary = 'wss://a.example/rpc';
  const entry = { name: 'B', url: 'https://b.example', credential: {
    environmentId: 'env-B', sessionId: 'ses-B', token: 'A'.repeat(43), publicKey: 'B'.repeat(43),
    device: { id: 'dev-B', name: 'test', role: 'responder', scopes: ['thread:read'] },
    key: 'test-only', pairedAt: now,
  } };
  assert.equal(savedHost(entry, primary, 'env-A')?.url, 'wss://b.example/rpc');
  assert.equal(savedHost(entry, primary, 'env-B'), null);
  // security-allow(plain-http): 反例，只断言拒绝非回环明文地址，不发出网络请求。
  for (const url of ['https://a.example', 'http://b.example', 'https://b.example/#/inbox', '']) {
    assert.equal(savedHost({ ...entry, url }, primary, 'env-A'), null);
  }
  assert.equal(savedHost({ ...entry, credential: {} }, primary, 'env-A'), null);
});
