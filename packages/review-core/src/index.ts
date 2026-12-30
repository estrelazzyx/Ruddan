/**
 * @marina/review-core —— 变更包的核心逻辑（WP-14 的纯逻辑部分，FR-REV）。
 *
 * - `parseUnifiedDiff`：解析 `git diff` 的输出（FR-REV-01 的展示基础）
 * - `annotate` / `followAnnotation` / `composeAnnotationMessage`：行内批注与回传（FR-REV-02、03）
 * - `runVerification` / `refreshEvidence` / `mergeAdvice` / `canMerge`：验证证据、过期、合并建议（FR-REV-05、06、08、13）
 * - `assembleChangePackage` / `detectRiskFlags` / `summarizeChanges` / `readingOrder` / `composeDescription`：变更包本身（FR-REV-04、07、09、10）
 *
 * 不碰网络、不调用模型、不读 Git 凭据。Git 的操作由 `@marina/git-core` 或服务端完成，这里只吃它给的 diff 文本。
 */
export type { AnnotationInput, ChangePackage, DiffSource, Evidence, EvidenceCheck, EvidenceStatus, FileDiff, PullRequest, RiskFlag, RiskFlagKind } from '@marina/contracts';
export * from './diff.ts';
export * from './annotations.ts';
export * from './evidence.ts';
export * from './package.ts';
