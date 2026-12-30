/** 本包所有可预期的失败。code 说明是哪一条规则没满足，调用方据此给出提示。 */
export type PrFlowCode =
  /** 合并只能由人发起（FR-GIT-06）。 */
  | 'needs-human'
  /** 分支头和人确认过的不是同一个提交（FR-GIT-06）。 */
  | 'head-moved'
  /** 拿不到分支头，没法确认。 */
  | 'head-unknown'
  /** 人确认过的分支头写得不合法。 */
  | 'bad-head-sha'
  /** PR 不是打开状态。 */
  | 'not-open'
  /** 没有可回传的评审意见或失败的检查（FR-GIT-10）。 */
  | 'nothing-to-repair'
  /** 没有指明回传到哪个线程，或者没有幂等标识。 */
  | 'bad-target'
  /** 回传的上限不是正整数。 */
  | 'bad-limits'
  /** 署名尾注的配置项不是 keep 或 strip（FR-GIT-09）。 */
  | 'bad-policy'
  /** 合并时没有提交说明可读。 */
  | 'no-commits'
  /** 合并提交没有标题：不止一个提交时必须由调用方给出。 */
  | 'bad-subject';

export class PrFlowError extends Error {
  readonly code: PrFlowCode;

  constructor(code: PrFlowCode, message: string) {
    super(message);
    this.name = 'PrFlowError';
    this.code = code;
  }
}
