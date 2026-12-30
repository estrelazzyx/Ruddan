/**
 * @marina/pr-flow：PR 流转的纯逻辑。
 * 合并守卫、issue 引用与关联回链、评审意见与失败检查的一键回传、合并时的署名尾注。不调用任何平台的接口。见 README.md。
 * ⚠ 各平台地址写法与关联回链的方式没有对真实平台验证过；各家智能体的署名邮箱只核对到 README 里写的程度。
 */

export { PrFlowError } from './errors.ts';
export type { PrFlowCode } from './errors.ts';

export { AGENT_PR_ACTIONS, assertCanMerge, canPerform, normaliseSha } from './merge.ts';
export type { MergeActor, MergeCheck, MergeRequest, PrAction } from './merge.ts';

export {
  DEFAULT_AGENT_IDENTITIES,
  DEFAULT_AGENT_TRAILER_POLICY,
  cleanMergeMessage,
  composeSquashMessage,
  isAgentTrailer,
  splitTrailers,
  stripAgentTrailers,
} from './trailers.ts';
export type { AgentTrailerPolicy, CommitTrailer, MessageParts, SquashInput, TrailerOptions, TrailerResult } from './trailers.ts';

export {
  findIssueRefs,
  issueBackLink,
  issueBranchPrefix,
  parseIssueRef,
} from './issues.ts';
export type { Forge, IssueContext, IssueProvider, IssueRef, Tracker } from './issues.ts';

export { DEFAULT_REPAIR_LIMITS, buildRepairPrompt, sendRepair } from './repair.ts';
export type {
  FailedCheckInput,
  RepairCounts,
  RepairInput,
  RepairLimits,
  RepairMessage,
  RepairOptions,
  RepairPlan,
  RepairTarget,
  ReviewInput,
  SendToThread,
} from './repair.ts';
