/**
 * 把契约里的 PR（`PullRequest`，服务端 `git.refreshPr` 给界面的那一份）变成 PR 监视用的快照。
 *
 * 契约的形状以「够人看」为准，有几处信息是没有的，这里按保守的方式映射，读不到的不猜：
 * - 评论没有标识，而且只留最新的 50 条：用作者、位置、时间加正文的指纹拼一个稳定的键，同一条评论每次算出来都一样。
 * - 检查没有「必需」标记：所以从契约的数据里不会得出「必需检查全部通过」这件事。
 * - 没有单独的评审（GitHub 的评审并进了评论）：不会得出「有新评审」这件事。
 * - 冲突状态可能未知：照实记成未知，监视器不会据此下结论。
 * - 列表可能不完整（分页被截断、读取失败）：原样带给监视器。
 *
 * ⚠ 对照的是 2026-12-13 的契约与 `apps/server/src/pr-status.ts`；那边的形状变了，这里要跟着改。
 */
import type { PullRequest } from '@marina/contracts';
import type { CheckStatus, PrSnapshot } from './pr-watch.ts';

type ContractCheckStatus = 'pending' | 'failed' | 'passed' | 'skipped' | 'unknown';

const CHECK_STATUS: Record<ContractCheckStatus, CheckStatus> = {
  pending: 'running',
  failed: 'failure',
  passed: 'success',
  skipped: 'skipped',
  // 认不出的状态不当失败，也不当通过。
  unknown: 'neutral',
};

/** FNV-1a，32 位。只用来认出「是不是同一条评论」，不用来防篡改。 */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** 一条评论的稳定标识：同一条评论每次算出来都一样。 */
export function commentKeyOf(comment: { author: string; location: string | null; body: string; timestamp: number }): string {
  return [comment.timestamp, comment.author, comment.location ?? '', fingerprint(comment.body)].join('|');
}

export interface SnapshotOptions {
  /** 这些账号发的评论不算数（机器人自己、智能体自己）。不分大小写。 */
  ignoreCommentAuthors?: readonly string[];
}

/**
 * 契约的 PR 还没有快照（还没同步过）时返回 null。
 */
export function snapshotFromPullRequest(pr: PullRequest, options: SnapshotOptions = {}): PrSnapshot | null {
  const snapshot = pr.snapshot;
  if (snapshot === undefined) return null;
  const ignored = new Set((options.ignoreCommentAuthors ?? []).map((author) => author.toLowerCase()));
  const commentIds = [
    ...new Set(
      snapshot.comments
        .filter((comment) => !ignored.has(comment.author.toLowerCase()))
        .map((comment) => commentKeyOf(comment)),
    ),
  ];
  const statusOf = (status: string): CheckStatus => CHECK_STATUS[status as ContractCheckStatus] ?? 'neutral';
  return {
    repo: pr.url,
    number: Number(pr.id),
    headSha: snapshot.head ?? '',
    checks: snapshot.checks.map((check) => ({ name: check.name, status: statusOf(check.status) })),
    reviews: [],
    mergeable: pr.hasConflicts === null ? null : !pr.hasConflicts,
    inMergeQueue: false,
    commentIds,
    incomplete: snapshot.incomplete,
  };
}
