/**
 * 变更包、证据、检查点、批注与 PR（FR-REV、FR-WS-05、06、FR-GIT）。
 * 这些类型供界面、git-core 与 review-core 共用；方法见 methods.ts。
 */

export type DiffLineType = 'context' | 'add' | 'del';

export interface DiffLine {
  type: DiffLineType;
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface FileDiff {
  path: string;
  oldPath: string | null;
  status: FileStatus;
  additions: number;
  deletions: number;
  isBinary: boolean;
  hunks: DiffHunk[];
}

/** diff 的来源（FR-REV-01）。本回合改动不得混入拉取、合并带来的无关文件。 */
export type DiffSource = 'turn' | 'uncommitted' | 'branch' | 'commits' | 'staged';

/** passed 通过；failed 失败；missing 项目没声明或没跑；expired 绑定的工作树状态已变化（FR-REV-13）；skipped 被用户跳过。 */
export type EvidenceStatus = 'passed' | 'failed' | 'missing' | 'expired' | 'skipped';

export interface EvidenceCheck {
  name: string;
  command: string;
  status: 'passed' | 'failed' | 'skipped';
  durationMs: number;
  summary: string;
}

export interface Evidence {
  status: EvidenceStatus;
  checks: EvidenceCheck[];
  /** 产生证据时工作树所处的检查点（FR-REV-13）。 */
  boundCheckpointId: string | null;
  generatedAt: number;
  expiredAt: number | null;
}

export type RiskFlagKind = 'sensitivePath' | 'lockfile' | 'migration' | 'largeDeletion' | 'overlap';

export interface RiskFlag {
  kind: RiskFlagKind;
  message: string;
}

export type AnnotationSide = 'old' | 'new';

/** 新建批注时的输入；批注固定到确切的行（FR-REV-02）。 */
export interface AnnotationInput {
  path: string;
  side: AnnotationSide;
  line: number;
  body: string;
}

export interface Annotation extends AnnotationInput {
  endLine?: number;
  location?: 'attached' | 'moved' | 'renamed' | 'lost';
  id: string;
  createdAt: number;
  resolved: boolean;
}

export type PrState = 'open' | 'merged' | 'closed';

export interface PrCheck {
  name: string;
  status: 'pending' | 'failed' | 'passed' | 'skipped' | 'unknown';
  summary: string;
}

export interface PrComment {
  author: string;
  location: string | null;
  body: string;
  timestamp: number;
}

export interface PrWatchStatus {
  state: 'off' | 'watching' | 'paused';
  reason: 'limit' | 'read' | 'send' | 'unconfirmed' | 'mode' | 'parent' | null;
  /** 正在等智能体确认接收。此时不计入已唤醒次数，不重复发。 */
  awaitingDelivery?: boolean;
  /** 仅在有变化待核对时显示。监视器等待下次检查，不占用对话的消息队列。 */
  deferred?: 'approval' | 'plan' | 'busy' | 'failed' | 'capacity' | 'rateLimited' | 'unavailable';
  /** 子任务的 PR 留在原处，确认后只唤醒主对话。只对本机开放。 */
  wakeParent?: { threadId: string; title: string; available: boolean };
  maxWakes: number;
  maxFailures: number;
  failures: number;
  wakes: number;
  lastPoll: number | null;
  pending: boolean;
  snapshotId: string | null;
}

export type AutoMergeReason = 'cancelled' | 'expired' | 'changed' | 'workspace' | 'checks' | 'blocked'
  | 'read' | 'rejected' | 'uncertain' | 'shutdown';

export type AutoMergeStatus = { state: 'off' } | {
  state: 'waiting' | 'submitting' | 'stopped' | 'merged';
  jobId: string;
  url: string;
  head: string;
  base: string;
  squash: boolean;
  expiresAt: number;
  lastPoll: number | null;
  failures: number;
  reason: AutoMergeReason | null;
  waitingOn: 'checks' | 'platform' | null;
};

export interface PullRequest {
  id: string;
  url: string;
  title: string;
  state: PrState;
  checks: 'pending' | 'passed' | 'failed' | 'none' | 'unknown';
  hasConflicts: boolean | null;
  snapshot?: {
    id: string;
    at: number;
    head: string | null;
    baseBranch?: string;
    checks: PrCheck[];
    comments: PrComment[];
    reviewIds?: string[];
    requiredPassed?: boolean;
    inMergeQueue?: boolean;
    /** 仅在当前分支头与平台合并策略均可核对时给出。 */
    mergeGate?: 'ready' | 'waiting' | 'blocked';
    incomplete: ('checks' | 'comments')[];
  };
}

/** 线程进入就绪时产出的对象：diff、验证证据、变更说明、关联的 PR（FR-REV）。 */
export interface VerificationInfo {
  command: string[] | null;
  approved: boolean;
  running: boolean;
  problem: string | null;
  canRun: boolean;
}

export interface ChangePackage {
  verification?: VerificationInfo;
  merge?: { recommended: boolean; reasons: string[] };
  threadId: string;
  diff: FileDiff[];
  additions: number;
  deletions: number;
  evidence: Evidence;
  /** 智能体自己的说明；用户应能单独看到实际改了什么（FR-REV-04）。 */
  agentNotes: string;
  riskFlags: RiskFlag[];
  /** 仅包含本范围内有交集的相对路径。检查未覆盖全部工作树时显式标记。 */
  overlap?: { threads: { id: string; title: string; paths: string[]; count: number }[]; incomplete: boolean };
  annotations: Annotation[];
  pr: PullRequest | null;
}

/** 回合结束后捕获的检查点，存为隐藏 Git ref，不向用户分支添加提交（FR-WS-05）。 */
export interface Checkpoint {
  id: string;
  /** 线程内的序号，从 1 开始。回滚时按它定位。 */
  seq: number;
  threadId: string;
  turnId: string | null;
  label: string;
  createdAt: number;
  isBase: boolean;
  filesChanged?: number;
  /** 核对过本机对话位置与工作树后才能申请分叉。版本失效时必须重新查看列表。 */
  restoreVersion?: string;
  restoreBlock?: 'unbound' | 'busy' | 'workspace';
}

export type WorktreeStatus = 'active' | 'merged' | 'stale';
export type WorktreeBlock = 'unknownBase' | 'unmerged' | 'ownership' | 'unavailable' | 'locked'
  | 'busy' | 'shared' | 'dirty' | 'localOnly';

/** 仅限本机核对项目的安装命令。version 绑定所见的工作树、配置、批准和执行状态。 */
export interface WorktreeInstallation {
  threadId: string;
  projectRoot: string;
  cwd: string;
  state: 'not-needed' | 'pending-approval' | 'pending' | 'running' | 'done' | 'failed' | 'unavailable';
  command: string[] | null;
  approved: boolean;
  version: string;
  problem?: 'config' | 'directory' | 'interrupted';
}

export interface WorktreeInfo {
  threadId: string;
  threadTitle: string;
  path: string;
  branch: string;
  baseBranch: string;
  diskBytes: number;
  /** 只统计普通文件，不跟随符号链接。目录不全时不要当作精确值。 */
  diskEstimate?: 'partial' | 'unknown';
  cleanupBlocked?: WorktreeBlock;
  /** 绑定目录、源提交和基准提交的确认版本，仅在允许清理时下发。 */
  cleanupVersion?: string;
  /** 本机单线程归档前看到的规则，确认时检查是否已改变。 */
  archiveCleanup?: { mode: 'autoOnMerge'; days: null; version: string } | { mode: 'keepDays'; days: number; version: string };
  /** 本次归档实际保留的计划，最早可清理时间用服务端毫秒时间表示。 */
  pendingCleanup?: { mode: 'autoOnMerge' | 'keepDays'; eligibleAt: number };
  status: WorktreeStatus;
  prUrl: string | null;
}

/** 文件序号只在同一变更包内有效。正数是新行，负数是原文行，0 表示仅定位文件。 */
export interface GuideStep {
  index: number;
  line: number;
  category: 'source' | 'test' | 'config' | 'doc' | 'mechanical';
  risks: RiskFlagKind[];
  explanation?: string;
  focus?: string;
}
