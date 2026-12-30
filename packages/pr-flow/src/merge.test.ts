import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PrFlowError } from './errors.ts';
import { AGENT_PR_ACTIONS, assertCanMerge, canPerform, normaliseSha } from './merge.ts';
import type { MergeRequest, PrAction } from './merge.ts';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';

const request = (patch: Partial<MergeRequest> = {}): MergeRequest => ({
  requestedBy: 'human',
  state: 'open',
  expectedHeadSha: HEAD,
  currentHeadSha: HEAD,
  ...patch,
});

function outcome(input: MergeRequest): string {
  try {
    assertCanMerge(input);
    return 'ok';
  } catch (error) {
    return error instanceof PrFlowError ? error.code : `不是 PrFlowError：${String(error)}`;
  }
}

test('FR-GIT-06 合并守卫：人发起、分支头没动才放行，返回确认过的分支头', () => {
  assert.deepEqual(assertCanMerge(request()), { headSha: HEAD });
  // 写法上的出入不算移动：大小写、首尾空白。
  assert.deepEqual(assertCanMerge(request({ expectedHeadSha: `  ${HEAD.toUpperCase()} ` })), { headSha: HEAD });
  const short = HEAD.slice(0, 12);
  assert.deepEqual(assertCanMerge(request({ expectedHeadSha: short, currentHeadSha: short })), { headSha: short });
});

test('FR-GIT-06 合并只能由人发起；读取、评论、更新对智能体开放', () => {
  assert.equal(outcome(request({ requestedBy: 'agent' })), 'needs-human');
  // 智能体发起的合并不看别的条件，原因一律是这一条。
  assert.equal(outcome(request({ requestedBy: 'agent', currentHeadSha: OTHER, state: 'closed' })), 'needs-human');
  assert.equal(canPerform('agent', 'merge'), false);
  for (const action of AGENT_PR_ACTIONS) assert.equal(canPerform('agent', action), true, action);
  const everything: readonly PrAction[] = [...AGENT_PR_ACTIONS, 'merge'];
  for (const action of everything) assert.equal(canPerform('human', action), true, action);
  assert.deepEqual([...AGENT_PR_ACTIONS], ['read', 'comment', 'update']);
});

test('FR-GIT-06 分支头动了、读不到、写错了，或者 PR 已不在打开状态，都不能合并', () => {
  assert.equal(outcome(request({ currentHeadSha: OTHER })), 'head-moved');
  // 缩写和全称不是同一种写法：不替人推断，除非两边一样。
  assert.equal(outcome(request({ expectedHeadSha: HEAD.slice(0, 7) })), 'head-moved');
  assert.equal(outcome(request({ currentHeadSha: null })), 'head-unknown');
  assert.equal(outcome(request({ currentHeadSha: '' })), 'head-unknown');
  assert.equal(outcome(request({ currentHeadSha: 'not-a-sha' })), 'head-unknown');
  assert.equal(outcome(request({ expectedHeadSha: 'not-a-sha' })), 'bad-head-sha');
  assert.equal(outcome(request({ expectedHeadSha: 'abc12' })), 'bad-head-sha');
  assert.equal(outcome(request({ state: 'merged' })), 'not-open');
  assert.equal(outcome(request({ state: 'closed' })), 'not-open');
  // PR 关了的时候，先说状态，再说分支头。
  assert.equal(outcome(request({ state: 'closed', currentHeadSha: OTHER })), 'not-open');

  assert.equal(normaliseSha(' ABC1234 '), 'abc1234');
  assert.equal(normaliseSha('abc123'), null);
  assert.equal(normaliseSha('g123456'), null);
});

test('FR-GIT-06 错误带着明确的原因，界面上可以直接区分', () => {
  assert.throws(() => assertCanMerge(request({ requestedBy: 'agent' })), (error: unknown) => {
    return error instanceof PrFlowError && error.code === 'needs-human' && error.name === 'PrFlowError';
  });
  assert.throws(() => assertCanMerge(request({ currentHeadSha: OTHER })), (error: unknown) => {
    return error instanceof PrFlowError && error.code === 'head-moved' && /重新查看改动/.test(error.message);
  });
});
