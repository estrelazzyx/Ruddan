/**
 * 合并守卫（FR-GIT-06）。
 *
 * 智能体可以读、评论、更新 PR，唯独合并必须由人发起，而且发起那一刻的分支头
 * 要和人确认过的是同一个提交。这里不执行合并，只给出「可以合并」或者一个明确的原因。
 *
 * 检查通过和真正合并之间还有一小段时间，分支头仍可能被推。所以调用平台合并接口时
 * 要把返回的 headSha 一并带上，让平台在分支头又动了的时候自己再拒绝一次。
 */
import { PrFlowError } from './errors.ts';

export type MergeActor = 'human' | 'agent';

/** 7 位缩写到完整的 64 位提交号都认；比较时不分大小写，但两边要一样长。 */
const SHA = /^[0-9a-f]{7,64}$/;

export interface MergeRequest {
  /** 谁发起的。 */
  requestedBy: MergeActor;
  /** PR 当前的状态。 */
  state: 'open' | 'merged' | 'closed';
  /** 人在界面上看到、并确认可以合并时的分支头。 */
  expectedHeadSha: string;
  /** 发起合并这一刻从平台读到的分支头；读不到时为 null。 */
  currentHeadSha: string | null;
}

export interface MergeCheck {
  /** 确认没有移动的分支头，小写。调用平台合并接口时原样带上。 */
  headSha: string;
}

/** 提交号规范化：去首尾空白、转小写；不是十六进制写法时返回 null。 */
export function normaliseSha(sha: string): string | null {
  const lower = sha.trim().toLowerCase();
  return SHA.test(lower) ? lower : null;
}

/** 智能体能对 PR 做的事：读取、评论、更新。合并不在其中。 */
export const AGENT_PR_ACTIONS = ['read', 'comment', 'update'] as const;

export type PrAction = (typeof AGENT_PR_ACTIONS)[number] | 'merge';

/** 这个人能不能对 PR 做这件事。只有合并区分人和智能体。 */
export function canPerform(actor: MergeActor, action: PrAction): boolean {
  return action === 'merge' ? actor === 'human' : true;
}

/**
 * 能合并时返回分支头；不能合并时抛出 PrFlowError，code 说明原因。
 * 检查的顺序是有意的：是谁发起的排在最前，智能体发起的合并不需要再看别的条件。
 */
export function assertCanMerge(request: MergeRequest): MergeCheck {
  if (request.requestedBy !== 'human') {
    throw new PrFlowError('needs-human', '合并只能由人发起');
  }
  if (request.state !== 'open') {
    throw new PrFlowError('not-open', `PR 不是打开状态（${request.state}）`);
  }
  const expected = normaliseSha(request.expectedHeadSha);
  if (expected === null) {
    throw new PrFlowError('bad-head-sha', '确认时的分支头不是合法的提交号');
  }
  const current = request.currentHeadSha === null ? null : normaliseSha(request.currentHeadSha);
  if (current === null) {
    throw new PrFlowError('head-unknown', '读不到分支头，无法确认它没有移动');
  }
  if (current !== expected) {
    throw new PrFlowError('head-moved', '分支头在人确认之后移动了，请重新查看改动');
  }
  return { headSha: current };
}
