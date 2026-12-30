/**
 * 变更包：把 diff、证据、批注、风险标记组装成契约里的 `ChangePackage`，并给出它的哈希（FR-REV-01、04、07、09、10）。
 *
 * 哈希只取决于 diff 的内容与基准。人审阅通过的是某一个哈希的变更包；合并之前内容变了，哈希就对不上。
 * 这里不调用任何模型：提交信息与 PR 描述是从事实（文件、增删行、证据）拼出来的底稿，模型写的标题和概述可以传进来。
 */
import { categorize, LOCKFILES, type ChangeCategory } from './summary.ts';
export { categorize, summarizeChanges, type ChangeCategory, type AreaSummary, type ChangeSummary } from './summary.ts';

import { createHash } from 'node:crypto';
import type { Annotation, ChangePackage, DiffSource, Evidence, FileDiff, PullRequest, RiskFlag, RiskFlagKind } from '@marina/contracts';
import { evidenceLabel, mergeAdvice } from './evidence.ts';
import { parseUnifiedDiff, toFileDiff, type ParsedFile } from './diff.ts';

/** 比契约里的 `ChangePackage` 多出：哈希、diff 的来源与基准、生成时间。 */
export interface SealedChangePackage extends ChangePackage {
  /** 内容哈希。同样的 diff 与基准总是得到同样的值。 */
  hash: string;
  source: DiffSource;
  base: string | null;
  head: string | null;
  generatedAt: number;
  /** 默认是否建议合并，以及原因。 */
  merge: { recommended: boolean; reasons: string[] };
}

export interface AssembleInput {
  threadId: string;
  /** diff 的来源（FR-REV-01）。本回合改动由调用方用检查点算好，这里只负责如实记录。 */
  source: DiffSource;
  /** `git diff` 的输出。变更包的内容与哈希都从它算。 */
  diffText: string;
  base?: string | null;
  head?: string | null;
  evidence: Evidence;
  /** 智能体自己的说明。它和“实际改了什么”是两回事（FR-REV-04），所以分开存。 */
  agentNotes?: string;
  annotations?: readonly Annotation[];
  pr?: PullRequest | null;
  /** 与其他未合并的线程改动重叠的文件（FR-REV-09）。 */
  overlapPaths?: readonly string[];
  /** 建议合并与否时用的证据策略。 */
  policy?: Parameters<typeof mergeAdvice>[1];
  now?: number;
}

/** 内容哈希。只看 diff 的来源、基准、终点和 diff 本身，与生成时间、批注无关。 */
export function packageHash(input: { source: DiffSource; base: string | null; head: string | null; diffText: string }): string {
  const digest = createHash('sha256').update(input.diffText).digest('hex');
  return createHash('sha256').update(`${input.source}\0${input.base ?? ''}\0${input.head ?? ''}\0${digest}`).digest('hex');
}

export function assembleChangePackage(input: AssembleInput): SealedChangePackage {
  const files = parseUnifiedDiff(input.diffText);
  const base = input.base ?? null;
  const head = input.head ?? null;
  const merge = mergeAdvice(input.evidence, input.policy);
  return {
    threadId: input.threadId,
    diff: files.map(toFileDiff),
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    evidence: input.evidence,
    agentNotes: (input.agentNotes ?? '').trim(),
    riskFlags: detectRiskFlags(files, { overlapPaths: input.overlapPaths }),
    annotations: [...(input.annotations ?? [])],
    pr: input.pr ?? null,
    hash: packageHash({ source: input.source, base, head, diffText: input.diffText }),
    source: input.source,
    base,
    head,
    generatedAt: input.now ?? Date.now(),
    merge,
  };
}

// ---------- 改动属于哪一类 ----------

const SENSITIVE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|id_rsa|id_dsa|id_ecdsa|id_ed25519|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials\.json|[^/]*service[-_]?account[^/]*\.json|keystore\.(?:jks|keystore)|[^/]*\.kdbx|secrets?\.(?:json|ya?ml|toml)|\.aws|\.ssh|secrets?)(?:\/|$)|\.(?:pem|p12|pfx)$/i;
/** 这些是给人抄的样例，里面没有真东西。 */
const SENSITIVE_EXAMPLES = /\.example$|\.sample$|\.template$|^\.env\.dist$/;
const MIGRATION_DIRS = /(?:^|\/)(?:migrations?|db\/migrate|alembic\/versions|flyway|sql\/migrations?|prisma\/migrations)(?:\/|$)/;
const MIGRATION_NAMES = /(?:^|\/)\d{4}_\d{2}_\d{2}_[^/]+\.(?:py|sql|rb|js|ts|go)$/;

/**
 * 阅读顺序：源码在前，测试、配置、文档其次，机械性改动（锁文件、生成物、二进制）排到最后（FR-REV-10 里不依赖模型的那一半）。
 */
const CATEGORY_ORDER: Record<ChangeCategory, number> = { source: 0, test: 1, config: 2, doc: 3, mechanical: 4 };

export function readingOrder<T extends Pick<FileDiff, 'path' | 'isBinary'>>(files: readonly T[]): T[] {
  return files
    .map((file, index) => ({ file, index, rank: CATEGORY_ORDER[categorize(file.path, file.isBinary)] }))
    .toSorted((left, right) => left.rank - right.rank || (left.file.path < right.file.path ? -1 : left.file.path > right.file.path ? 1 : left.index - right.index))
    .map((item) => item.file);
}

// ---------- 风险标记（FR-REV-09） ----------

/** 单个文件删除这么多行就算大范围删除。 */
export const LARGE_DELETION_LINES = 300;

export function detectRiskFlags(files: readonly Pick<FileDiff, 'path' | 'oldPath' | 'additions' | 'deletions'>[], options: { overlapPaths?: readonly string[] } = {}): RiskFlag[] {
  const flags: RiskFlag[] = [];
  const add = (kind: RiskFlagKind, message: string): void => {
    flags.push({ kind, message });
  };
  const changed = new Set(files.flatMap(file => file.oldPath ? [file.path, file.oldPath] : [file.path]));

  const sensitive = [...changed].filter((path) => SENSITIVE.test(path) && !SENSITIVE_EXAMPLES.test(path));
  if (sensitive.length > 0) {
    add('sensitivePath', `改动涉及可能含有机密的文件：${sensitive.slice(0, 5).join('、')}${sensitive.length > 5 ? ` 等 ${sensitive.length} 个` : ''}。合并前请确认里面没有真实的密钥。`);
  }
  const locks = [...changed].filter((path) => LOCKFILES.test(path));
  for (const path of locks.slice(0, 3)) add('lockfile', `改动了锁文件 ${path}：依赖的版本变了，请确认这是有意为之。`);
  const migrations = [...changed].filter((path) => MIGRATION_DIRS.test(path) || MIGRATION_NAMES.test(path));
  for (const path of migrations.slice(0, 3)) add('migration', `含数据库迁移脚本 ${path}：请确认它可以在已有数据上执行，以及能否回退。`);

  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const big = files.filter((file) => file.deletions >= LARGE_DELETION_LINES);
  if (big.length > 0) {
    add('largeDeletion', `大范围删除：${big.slice(0, 3).map((file) => `${file.path}（−${file.deletions}）`).join('、')}${big.length > 3 ? ` 等 ${big.length} 个文件` : ''}。请确认没有误删。`);
  } else if (deletions >= 1000 && deletions > 5 * Math.max(additions, 1)) {
    add('largeDeletion', `整体删除了 ${deletions} 行、只新增 ${additions} 行。请确认没有误删。`);
  }

  const overlap = [...new Set(options.overlapPaths)].filter((path) => changed.has(path));
  if (overlap.length > 0) {
    add('overlap', `与其他未合并的线程改动了同一文件：${overlap.slice(0, 5).join('、')}${overlap.length > 5 ? ` 等 ${overlap.length} 个` : ''}。合并时可能冲突。`);
  }
  return flags;
}

// ---------- 提交信息与 PR 描述（FR-REV-07） ----------

export type DescriptionStyle = 'conventional' | 'plain';

export interface DescriptionInput {
  kind: 'commit' | 'pull-request';
  style: DescriptionStyle;
  /** 人或模型写的一句话标题。没有就从改动里生成一个中性的。 */
  title?: string;
  /** 人或模型写的概述。 */
  summary?: string;
  files: readonly ParsedFile[];
  evidence: Evidence;
  agentNotes?: string;
  riskFlags?: readonly RiskFlag[];
  unresolvedAnnotations?: number;
  /** 对外分享时只展示状态和耗时，避免暴露本地命令参数。 */
  verificationSummaryOnly?: boolean;
  verifying?: boolean;
  branch?: string;
  baseBranch?: string;
}

/** 最多在描述里逐个列出多少个文件。 */
const MAX_LISTED_FILES = 20;

function fileLine(file: ParsedFile): string {
  const stats = file.isBinary ? '（二进制）' : file.additions + file.deletions === 0 ? '（无文本改动）' : `（+${file.additions} −${file.deletions}）`;
  if (file.kind === 'renamed' && file.oldPath) return `${file.oldPath} → ${file.path} ${stats}`;
  const verb = file.kind === 'added' ? '新增' : file.kind === 'deleted' ? '删除' : '';
  return `${verb ? `${verb} ` : ''}${file.path} ${stats}`;
}

/** 从改动本身推一个提交类型。推不准的时候用 feat，由人改。 */
function inferType(files: readonly ParsedFile[]): string {
  const kinds = new Set(files.map((file) => categorize(file.path, file.isBinary)));
  if (kinds.size === 1) {
    const only = [...kinds][0];
    if (only === 'test') return 'test';
    if (only === 'doc') return 'docs';
    if (only === 'config') return 'chore';
    if (only === 'mechanical') return files.every((file) => LOCKFILES.test(file.path)) ? 'chore(deps)' : 'chore';
  }
  if (files.every((file) => LOCKFILES.test(file.path) || categorize(file.path, file.isBinary) === 'config')) return files.some((file) => LOCKFILES.test(file.path)) ? 'chore(deps)' : 'chore';
  return 'feat';
}

function neutralTitle(files: readonly ParsedFile[]): string {
  if (files.length === 0) return '（没有改动）';
  if (files.length === 1) {
    const file = files[0] as ParsedFile;
    const verb = file.kind === 'added' ? '新增' : file.kind === 'deleted' ? '删除' : '更新';
    return `${verb} ${file.path}`;
  }
  const first = (readingOrder(files)[0] as ParsedFile).path;
  return `更新 ${first} 等 ${files.length} 个文件`;
}

/**
 * 生成提交信息或 PR 描述的底稿（FR-REV-07）。
 * 验证那一节只写证据里真有的事：没验证就写“无验证证据”，不会写成已通过。
 */
export function composeDescription(input: DescriptionInput): string {
  const files = input.files;
  const style = input.style ?? 'conventional';
  const subject = (input.title ?? '').trim() || neutralTitle(files);
  const summary = (input.summary ?? '').trim() || (input.agentNotes ?? '').trim();
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const listed = readingOrder(files).slice(0, MAX_LISTED_FILES).map(fileLine);
  const overflow = files.length > MAX_LISTED_FILES ? `\n……另有 ${files.length - MAX_LISTED_FILES} 个文件` : '';
  const changes = [`改动 ${files.length} 个文件，+${additions} −${deletions}`, ...listed, overflow].filter(Boolean).join('\n');
  const evidence = input.evidence;
  const verification = input.verifying ? '正在验证工作区'
    : input.verificationSummaryOnly
      ? (evidence.status === 'missing' ? '无验证证据' : evidenceLabel(evidence))
      : [evidenceLabel(evidence), ...evidence.checks.map((check) => `- ${check.name}：${check.command}（${check.status === 'skipped' ? '未执行' : check.status === 'passed' ? '通过' : '失败'}，${(check.durationMs / 1000).toFixed(1)} 秒）`)].join('\n');
  const risks = input.riskFlags ?? [];

  const headline = files.length > 0 && style === 'conventional' && input.title === undefined ? `${inferType(files)}: ${subject}` : subject;
  if (input.kind === 'commit') {
    return [headline, summary && summary !== subject ? `\n${summary}` : '', `\n${changes}`].filter(Boolean).join('\n').trimEnd() + '\n';
  }

  const sections = [
    `## ${input.branch && input.baseBranch ? `${input.branch} → ${input.baseBranch}：` : ''}${headline}`,
    '',
    '## 改了什么',
    summary || '（还没有写概述）',
    '',
    '```',
    changes,
    '```',
    '',
    '## 验证',
    verification,
  ];
  if (risks.length > 0) sections.push('', '## 需要留意', ...risks.map((flag) => `- ${flag.message}`));
  if ((input.unresolvedAnnotations ?? 0) > 0) sections.push('', '## 批注', `还有 ${input.unresolvedAnnotations} 条审阅批注没有处理。`);
  return `${sections.join('\n')}\n`;
}
