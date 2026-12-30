/**
 * 工作区模块对外的入口（WP-5）。编排器只跟这个类打交道：
 * 建工作树、跑安装、存检查点、回滚、清理、算占用。
 */
import { resolve } from 'node:path';
import type { Db } from '../db.ts';
import { Checkpoints, type CaptureResult, type Checkpoint, type RollbackOptions, type RollbackResult } from './checkpoints.ts';
import {
  approveProjectCommand,
  listProjectCommandApprovals,
  loadProjectConfig,
  projectCommandApproval,
  revokeProjectCommandApprovals,
  type ApprovalRecord,
  type ApprovalStatus,
  type ConfigResult,
  type ProjectCommandKind,
  type ProjectConfig,
} from './config.ts';
import { removeMerged } from './cleanup.ts';
import { InstallLifecycle } from './install-lifecycle.ts';
import { WorktreeRetention } from './retention.ts';
import { GIT_PREFERENCES_SCHEMA, worktreeOptions } from './git-preferences.ts';
import { memberTree, sharedCheckout } from './members.ts';
import { WORKSPACE_SCHEMA } from './schema.ts';
import {
  createWorktree,
  diskUsage,
  getWorktree,
  isBranchMerged,
  listWorktrees,
  markWorktreeArchived,
  planWorktreeCleanup,
  removeWorktree,
  runInstall,
  type CleanupDecision,
  type CreateWorktreeInput,
  type CreateWorktreeResult,
  type DiskUsage,
  type RemoveResult,
  type RunInstallOptions,
  type RunInstallResult,
  type WorktreeRecord,
} from './worktrees.ts';

export interface WorkspaceDeps {
  now?: () => number;
  /** 把安装命令里的程序名解析成可执行文件。省略时在服务进程的 PATH 里找。 */
  resolveProgram?: (program: string) => Promise<string | null>;
  /** 额外传给安装命令的环境变量。默认不带服务端手里的任何密钥。 */
  installEnv?: Readonly<Record<string, string>>;
  installTimeoutMs?: number;
}

export class Workspace {
  readonly retention: WorktreeRetention;
  readonly installations: InstallLifecycle;
  private readonly db: Db;
  private readonly installOptions: RunInstallOptions;
  /** 检查点。也可以直接用，例如给没有工作树的线程（直接跑在项目根）存检查点。 */
  readonly checkpoints: Checkpoints;

  constructor(db: Db, deps: WorkspaceDeps = {}) {
    this.db = db;
    db.ensureSchema('workspace', WORKSPACE_SCHEMA);
    db.ensureSchema('git-preferences', GIT_PREFERENCES_SCHEMA);
    this.retention = new WorktreeRetention(db);
    this.installations = new InstallLifecycle(db);
    this.checkpoints = new Checkpoints(db, { now: deps.now ?? Date.now });
    this.installOptions = {
      resolveProgram: deps.resolveProgram,
      env: deps.installEnv,
      timeoutMs: deps.installTimeoutMs,
    };
  }

  // ---------- 项目配置与命令批准（FR-WS-08） ----------

  loadConfig(projectRoot: string): ConfigResult {
    return loadProjectConfig(projectRoot);
  }

  /** 人批准了项目的某条命令（install 或 verify）的确切文本。 */
  approveCommand(input: {
    projectRoot: string;
    kind: ProjectCommandKind;
    command: readonly string[];
    actor?: string | null;
  }): void {
    approveProjectCommand(this.db, { ...input, at: Date.now(), actor: input.actor ?? null });
  }

  commandApproval(input: { projectRoot: string; kind: ProjectCommandKind; command: readonly string[] }): ApprovalStatus {
    return projectCommandApproval(this.db, input);
  }

  listApprovals(projectRoot: string): ApprovalRecord[] {
    return listProjectCommandApprovals(this.db, projectRoot);
  }

  revokeApprovals(projectRoot: string, kind?: ProjectCommandKind): number {
    return revokeProjectCommandApprovals(this.db, projectRoot, kind);
  }

  // ---------- 工作树（FR-WS-01 到 04、11） ----------

  createWorktree(input: Omit<CreateWorktreeInput, 'at'>): CreateWorktreeResult {
    const config = worktreeOptions(this.db, input.repoRoot, input.config);
    return createWorktree(this.db, { ...input, config, at: Date.now() });
  }

  getWorktree(threadId: string): WorktreeRecord | null {
    return getWorktree(this.db, threadId) ?? memberTree(this.db, threadId) ?? null;
  }

  listWorktrees(options: { projectRoot?: string; includeRemoved?: boolean } = {}): WorktreeRecord[] {
    return listWorktrees(this.db, options);
  }

  /** 线程归档了。“保留 N 天”从这里开始算（FR-WS-03）。 */
  markArchived(threadId: string): void {
    markWorktreeArchived(this.db, threadId, Date.now());
  }

  /**
   * 工作区是否已经可以启动智能体：不需要安装，或安装已经成功。
   * 没有工作树的线程直接跑在项目目录里，也算就绪。
   */
  isReady(threadId: string): boolean {
    const record = getWorktree(this.db, threadId);
    return record ? record.ready : memberTree(this.db, threadId) !== null;
  }

  /** 跑项目的安装命令。没经人批准不会执行，执行前会重新读一遍配置。 */
  runInstall(threadId: string): Promise<RunInstallResult> {
    return this.installations.run(signal => runInstall(this.db, threadId, { ...this.installOptions, signal }));
  }

  planCleanup(record: Pick<WorktreeRecord, 'archivedAt'>, context: { merged: boolean; now: number }): CleanupDecision {
    return planWorktreeCleanup(DEFAULT_POLICY, record, context);
  }

  /** 这个工作树的分支有没有并进基准分支。配置有问题时按“没合并”处理。 */
  isMerged(record: Pick<WorktreeRecord, 'projectRoot' | 'branch' | 'baseCommit' | 'mergeRef'>): boolean {
    return isBranchMerged(record);
  }

  /** 移除工作树，分支保留。删除前会先把没存下的改动存成检查点，存不下就不删。 */
  removeWorktree(threadId: string): Promise<RemoveResult> {
    const record = getWorktree(this.db, threadId);
    return removeWorktree(this.db, threadId, {
      at: Date.now(),
      preserve: record === null ? undefined : () => this.checkpoints.capture(threadId, record.path),
    });
  }

  /** 一键清理已经合并的线程的工作树（FR-WS-04）。没合并的不动。 */
  async cleanupMerged(projectRoot: string): Promise<RemoveResult[]> {
    const results: RemoveResult[] = [];
    for (const record of listWorktrees(this.db, { projectRoot })) {
      if (!this.isMerged(record)) continue;
      try {
        // 已接入编排器的线程必须从有活动会话信息的 cleanupThread 入口清理。
        const removed = await removeMerged(this.db, record, current => {
          if (current.installStatus === 'running') return 'busy';
          const hasStore = this.db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'threads'").get();
          return hasStore && this.db.raw.prepare('SELECT 1 FROM threads WHERE id = ?').get(current.threadId) ? 'busy' : undefined;
        });
        results.push({ ok: true, alreadyRemoved: false, worktree: removed });
      } catch (error) {
        results.push({ ok: false, code: 'git-failed', message: error instanceof Error ? error.message : '未能完成清理' });
      }
    }
    return results;
  }

  /** 一个目录占多少磁盘。链接出去的共享目录不算。 */
  diskUsage(path: string, options: { maxEntries?: number } = {}): Promise<DiskUsage> {
    return diskUsage(path, options);
  }

  // ---------- 检查点（FR-WS-05、06、07） ----------

  /**
   * 回合结束后存一个检查点。有独立工作树的线程存它自己的工作树，
   * 否则存 cwd 所在的整棵工作树。相对用户分支没有变化时返回 skipped，这时不要把线程标成“有新改动”。
   */
  captureCheckpoint(threadId: string, cwd: string, options: { label?: string; allowEmpty?: boolean } = {}): CaptureResult {
    const record = getWorktree(this.db, threadId);
    return this.checkpoints.capture(threadId, record?.path ?? cwd, options);
  }

  listCheckpoints(threadId: string, cwd?: string): Checkpoint[] {
    const record = getWorktree(this.db, threadId);
    const dir = record?.path ?? cwd;
    return this.checkpoints.list(threadId, dir);
  }

  /**
   * 回滚到某个检查点。提供方回滚不了它的对话时，这里不会改动任何文件（FR-WS-06）。
   * 线程没有独立工作树（直接跑在项目目录里）时，工作树是共用的，要带 allowShared 才会真的回滚。
   */
  rollback(
    threadId: string,
    seq: number,
    options: Omit<RollbackOptions, 'shared'> & { cwd: string },
  ): RollbackResult {
    const record = getWorktree(this.db, threadId);
    const common = { providerCanRollback: options.providerCanRollback, beforeApply: options.beforeApply, afterApply: options.afterApply };
    if (record !== null && record.path === resolve(options.cwd) && !sharedCheckout(this.db, threadId)) {
      return this.checkpoints.rollback(threadId, record.path, seq, { ...common, shared: false });
    }
    return this.checkpoints.rollback(threadId, options.cwd, seq, {
      ...common,
      shared: true,
      allowShared: options.allowShared,
    });
  }
}

/** 默认的清理策略：归档或删除线程时先问人（FR-WS-03）。 */
const DEFAULT_POLICY = { mode: 'ask' } as const;
