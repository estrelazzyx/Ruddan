import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { RpcResult } from '../../lib/transport.ts';
import { MAX_AGE, forReading, mergeSnapshot, type Library } from './cache.ts';
import { reviewPath, reviewSnapshot, reviewSource, sources, withReview } from './reviews.ts';

const data: RpcResult<'change.get'> = {
  hash: 'abc', root: '/private/root', branch: 'dev', head: 'ab1', base: 'ab0',
  baseBranch: 'release/v2', remotes: ['private-remote'],
  pkg: {
    threadId: 't', additions: 1, deletions: 0, agentNotes: 'private-note', annotations: [], pr: null, riskFlags: [],
    evidence: { status: 'missing', checks: [], boundCheckpointId: 'private-ref', generatedAt: 100, expiredAt: null },
    diff: [{ path: 'a.ts', status: 'renamed', oldPath: 'b.ts', isBinary: false, additions: 1, deletions: 0,
      hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1,
        lines: [{ type: 'add', text: '<b>literal</b>', oldNo: null, newNo: 1 }] }] }],
  },
};
const copy = reviewSnapshot(data, '示例', 'branch', 100)!;
const owner = { environmentId: 'e', sessionId: 's' };
const library: Library = { ...owner, saveMessages: false, expiresAt: MAX_AGE * 2, threads: [], reviews: [copy] };

it('FR-REV-11 五个来源和不同基准分支互不覆盖，路径可往返', () => {
  const paths = sources.map(([source]) => reviewPath('t', source, data.baseBranch));
  assert.equal(new Set(paths).size, 5);
  assert.notEqual(copy.path, reviewPath('t', 'branch', 'other'));
  const query = new URLSearchParams(copy.path.split('?')[1]);
  assert.equal(query.get('base'), 'release/v2');
  assert.equal(reviewSource(query), 'branch');
  assert.equal(reviewSource(new URLSearchParams('source=unknown')), 'uncommitted');
  assert.equal(reviewPath('t', 'staged', 'main'), '/review/t?source=staged');
});

it('FR-REV-11 保存重命名与代码行，过滤证据和远端，二进制只留统计', () => {
  assert.deepEqual(copy.files, data.pkg.diff);
  assert.doesNotMatch(JSON.stringify(copy), /private/);
  const binary = structuredClone(data);
  binary.pkg.diff[0]!.isBinary = true;
  assert.deepEqual(reviewSnapshot(binary, '', 'staged', 1)?.files[0]?.hunks, []);
  const huge = structuredClone(data);
  huge.pkg.diff[0]!.hunks[0]!.lines[0]!.text = '字'.repeat(360000);
  assert.equal(reviewSnapshot(huge, '', 'commits', 1), null);
});

it('FR-REV-11 保存差异不会开启消息缓存，设备撤销、过期或切换环境后不可读', () => {
  assert.equal(forReading(library, owner, 101)?.reviews?.length, 1);
  assert.equal(forReading(library, { ...owner, sessionId: 'new' }, 101), null);
  assert.equal(forReading(library, { ...owner, environmentId: 'other' }, 101), null);
  assert.equal(forReading(library, null, 101), null);
  assert.equal(forReading(library, owner, MAX_AGE + 100)?.reviews?.length, 0);
  assert.equal(mergeSnapshot(library, owner, { id: 't', seq: 1, title: '', savedAt: 110, updatedAt: 110, messages: [], partial: false }), library);
});

it('FR-REV-11 保存同一范围只替换旧版，按保存时间保留五份', () => {
  const next = withReview([copy], { ...copy, savedAt: 101, hash: 'new' });
  assert.deepEqual(withReview(next, copy).map(r => r.hash), ['new']);
  const list = Array.from({ length: 6 }, (_, i) => ({ ...copy, path: reviewPath(String(i), 'turn', null), savedAt: i + 200 }));
  assert.deepEqual(list.reduce(withReview, next).map(r => r.savedAt), [205, 204, 203, 202, 201]);
});
