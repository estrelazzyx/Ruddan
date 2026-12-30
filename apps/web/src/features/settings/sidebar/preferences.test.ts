import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionInfo, ThreadSummary } from '@marina/contracts';
import { defaults, projectGroups, readSidebar, sidebarScope, toggle } from './preferences.ts';

function row(projectId: string | null, updatedAt: number, extra: Partial<ThreadSummary> = {}) {
  return { id: String(updatedAt), projectId, projectTitle: projectId?.split('/').at(-1), updatedAt,
    isArchived: false, isPinned: false, ...extra } as ThreadSummary;
}

const rows = [row('/one/A', 2), row('/two/B', 6, { isArchived: true }), row('/one/A', 1, { isPinned: true }),
  row('/two/B', 4), row('/two/A', 5), row(null, 3)];

test('侧栏按最新活动排列项目，项目内部保留对话置顶，不混合同名目录和临时对话', () => {
  const groups = projectGroups(rows, defaults);
  assert.deepEqual(groups.map(g => g.id), ['/two/A', '/two/B', '', '/one/A']);
  assert.deepEqual(groups.map(g => g.items.map(t => t.id)), [['5'], ['4'], ['3'], ['1', '2']]);
  assert.deepEqual(rows.map(t => t.id), ['2', '6', '1', '4', '5', '3']);
  assert.equal(new Set(groups.map(g => g.key)).size, 4);
});

test('名称与手动顺序都让置顶在前，新的活动不重排手动列表，项目偏好不含目录', () => {
  const groups = projectGroups(rows, { ...defaults, order: 'name' });
  assert.deepEqual(groups.map(g => g.id), ['/two/A', '/one/A', '/two/B', '']);
  const order = groups.map(g => g.key).reverse();
  const pinned = toggle([], order[2]!);
  const saved = JSON.stringify({ ...defaults, order: 'manual', pinned, manual: order, closed: [order[1]] });
  assert.ok(!saved.includes('/one/') && !saved.includes('/two/'));
  const visible = projectGroups([...rows, row('/two/A', 22), row('/new/Z', 23)], readSidebar(saved));
  assert.deepEqual(visible.map(g => g.id), ['/one/A', '', '/two/B', '/two/A', '/new/Z']);
  assert.deepEqual(toggle(pinned, order[2]!), []);
});

test('损坏的本机数据、非法选择和旧视图分开处理', () => {
  assert.deepEqual(readSidebar('{'), defaults);
  assert.deepEqual(readSidebar('null'), defaults);
  assert.equal(readSidebar(null, 'recent').view, 'recent');
  assert.equal(readSidebar('{}', 'active').view, 'projects');
  assert.deepEqual(readSidebar(JSON.stringify({ view: 'other', limit: -3, order: 'custom', summary: 'no',
    branch: 1, manual: '/private', pinned: [5, null, 'xx', 'xx', '路径'], closed: [false] })), { ...defaults, pinned: ['xx'] });
  const saved = { ...defaults, order: 'manual', view: 'active', summary: false, limit: 3, branch: true };
  assert.deepEqual(readSidebar(JSON.stringify(saved)), saved);
});

test('侧栏偏好按真实环境分开，未完成连接、失效、单对话访客或无目录权限不能复用', () => {
  const base = { kind: 'live' as const, supports: () => true };
  const session: SessionInfo = { kind: 'device', id: 'paired-only', scopes: ['thread:read'], deviceId: 'phone',
    guestThreadId: null, createdAt: 1, lastActiveAt: 1, idleExpiresAt: 2, revokedAt: null };
  assert.equal(sidebarScope(base), '');
  const one = { ...base, environmentId: 'one', session };
  assert.equal(sidebarScope(one), 'one');
  assert.equal(sidebarScope({ ...one, environmentId: 'two' }), 'two');
  assert.equal(sidebarScope({ ...one, supports: () => false }), '');
  for (const patch of [{ guestThreadId: 'only' }, { revokedAt: 1 }, { scopes: [] }, { kind: 'guest' as const }]) {
    assert.equal(sidebarScope({ ...one, session: { ...session, ...patch } }), '');
  }
});
