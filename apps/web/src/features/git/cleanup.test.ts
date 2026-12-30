import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestContext } from '../../lib/stub/testKit.ts';
import { createSeedWorld } from '../../lib/stub/world.ts';
import type { WorktreeBlock } from '../../lib/transport.ts';
import { canRemove, confirmedCleanup, worktreeSize } from './cleanup.ts';
import { createWorktreeStub } from './stub.ts';
import { worktreeMessages } from './messages.ts';

const blocks: WorktreeBlock[] = ['unknownBase', 'unmerged', 'ownership', 'unavailable', 'locked', 'busy', 'shared', 'dirty', 'localOnly'];

test('FR-WS-04 未合并、无版本或被阻止的目录不进入确认清单，每类原因都有双语说明', () => {
  const tree = createSeedWorld().worktrees[0]!;
  const merged = { ...tree, status: 'merged' as const, cleanupVersion: 'v1' };
  assert.equal(canRemove(null), false);
  assert.equal(canRemove({ ...tree, cleanupVersion: 'v1' }), false);
  assert.equal(canRemove({ ...merged, status: 'stale' }), false);
  assert.equal(canRemove({ ...tree, status: 'merged' }), false);
  assert.deepEqual(confirmedCleanup(merged), { confirm: true, threadId: tree.threadId, expectedVersion: 'v1' });
  for (const cleanupBlocked of blocks) {
    const blocked = { ...merged, cleanupBlocked };
    assert.equal(canRemove(blocked), false);
    assert.throws(() => confirmedCleanup(blocked));
    for (const language of ['zh-CN', 'en'] as const) assert.ok(worktreeMessages[language][cleanupBlocked]);
  }
});

test('FR-WS-04 小目录显示字节数和 KiB，不把小于 0.1 MB 的工作树显示为零', () => {
  assert.equal(worktreeSize(0, 'zh-CN'), '0 B');
  assert.equal(worktreeSize(47, 'zh-CN'), '47 B');
  assert.equal(worktreeSize(1536, 'en'), '1.5 KiB');
  assert.equal(worktreeSize(1024 * 1024, 'en'), '1 MB');
});

test('FR-WS-04 演示环境也按线程、确认版本与合并状态决定能否移除', async () => {
  const world = createSeedWorld(1798529916000);
  const { ctx } = createTestContext(world);
  const stub = createWorktreeStub(world);
  const list = stub['git.worktrees']!;
  const remove = stub['git.cleanupWorktree']!;
  const rows = (await list({}, ctx)).worktrees;
  const [merged] = rows.filter(canRemove);
  assert.ok(merged);
  const { threadId } = merged;
  assert.deepEqual((await list({ threadId }, ctx)).worktrees, [merged]);
  await assert.rejects(async () => remove({ ...confirmedCleanup(merged), expectedVersion: 'old' }, ctx));
  await assert.rejects(async () => remove({ ...confirmedCleanup(merged), threadId: rows[0]!.threadId }, ctx));
  assert.equal(world.worktrees.length, rows.length);
  await remove(confirmedCleanup(merged), ctx);
  assert.equal(world.worktrees.length, rows.length - 1);
  assert.equal(world.threads.find(t => t.id === threadId)?.branch, null);
  assert.deepEqual((await list({ threadId }, ctx)).worktrees, []);
  await assert.rejects(async () => remove(confirmedCleanup(merged), ctx));
});
