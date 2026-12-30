import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentKeyOf, snapshotFromPullRequest } from './pr-source.ts';
import type { PullRequest } from '@marina/contracts';

type Snapshot = NonNullable<PullRequest['snapshot']>;

function pr(patch: Partial<PullRequest> = {}, snapshot: Partial<Snapshot> = {}): PullRequest {
  return {
    id: '7',
    url: 'https://github.com/acme/shop/pull/7',
    title: '登录重构',
    state: 'open',
    checks: 'pending',
    hasConflicts: false,
    ...patch,
    snapshot: { id: 'snap-1', at: 1, head: 'a'.repeat(40), checks: [], comments: [], incomplete: [], ...snapshot },
  };
}

const comment = (author: string, body: string, timestamp = 1_000, location: string | null = null) => ({ author, body, timestamp, location });

test('FR-GIT-05 把契约里的 PR 转成监视用的快照；还没有快照的转不了', () => {
  assert.equal(snapshotFromPullRequest({ ...pr(), snapshot: undefined }), null);

  const snapshot = snapshotFromPullRequest(
    pr({ hasConflicts: true }, {
      head: 'b'.repeat(40),
      checks: [
        { name: 'ci', status: 'failed', summary: 'exit 1' },
        { name: 'lint', status: 'passed', summary: '' },
        { name: 'e2e', status: 'pending', summary: '' },
        { name: 'audit', status: 'skipped', summary: '' },
        { name: 'odd', status: 'unknown', summary: '' },
      ],
      comments: [comment('alice', '这里要判空', 2_000, 'src/app.ts:42'), comment('bob', '整体可以', 1_000)],
      incomplete: ['comments'],
    }),
  );
  assert.deepEqual(snapshot, {
    repo: 'https://github.com/acme/shop/pull/7',
    number: 7,
    headSha: 'b'.repeat(40),
    checks: [
      { name: 'ci', status: 'failure' },
      { name: 'lint', status: 'success' },
      { name: 'e2e', status: 'running' },
      { name: 'audit', status: 'skipped' },
      // 认不出的状态不当失败，也不当通过。
      { name: 'odd', status: 'neutral' },
    ],
    reviews: [],
    mergeable: false,
    inMergeQueue: false,
    commentIds: [commentKeyOf(comment('alice', '这里要判空', 2_000, 'src/app.ts:42')), commentKeyOf(comment('bob', '整体可以'))],
    incomplete: ['comments'],
  });
});

test('FR-GIT-05 冲突状态未知就记未知；分支头读不到就当空；评论的键稳定、重复的只算一条', () => {
  assert.equal(snapshotFromPullRequest(pr({ hasConflicts: null }, { head: null, incomplete: ['checks'] }))?.mergeable, null);
  assert.equal(snapshotFromPullRequest(pr({ hasConflicts: false }))?.mergeable, true);
  const headless = snapshotFromPullRequest(pr({ hasConflicts: false }, { head: null }))?.headSha;
  assert.equal(headless, '');

  const first = commentKeyOf(comment('alice', '同一条', 5, 'a.ts:1'));
  assert.equal(commentKeyOf(comment('alice', '同一条', 5, 'a.ts:1')), first);
  assert.notEqual(commentKeyOf(comment('alice', '同一条', 6, 'a.ts:1')), first);
  assert.notEqual(commentKeyOf(comment('alice', '同一条', 5, 'a.ts:2')), first);
  assert.notEqual(commentKeyOf(comment('bob', '同一条', 5, 'a.ts:1')), first);
  assert.notEqual(commentKeyOf(comment('alice', '另一条', 5, 'a.ts:1')), first);

  const same = snapshotFromPullRequest(
    pr({}, { comments: [comment('alice', '同一条'), comment('alice', '同一条'), comment('alice', '不同')] }),
  );
  assert.equal(same?.commentIds.length, 2);
});

test('FR-GIT-05 指定账号发的评论不算数，不分大小写', () => {
  const all = snapshotFromPullRequest(pr({}, { comments: [comment('marina-bot', '已关联'), comment('Alice', '请补测试')] }));
  assert.equal(all?.commentIds.length, 2);
  const filtered = snapshotFromPullRequest(
    pr({}, { comments: [comment('marina-bot', '已关联'), comment('Alice', '请补测试')] }),
    { ignoreCommentAuthors: ['Marina-Bot'] },
  );
  assert.deepEqual(filtered?.commentIds, [commentKeyOf(comment('Alice', '请补测试'))]);
});
