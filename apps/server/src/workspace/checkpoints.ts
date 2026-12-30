/**
 * 检查点（FR-WS-05、06、07）：每个回合结束后把工作树的状态存成一个隐藏的 Git 引用。
 * 全程只用 git 的底层命令：不往用户的分支加提交，不碰用户自己的暂存区，不触发任何 hook。
 * 回滚同理：先把当前状态另存一份，再把工作树和暂存区对齐到选中的检查点。
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Db } from '../db.ts';
import { describe, writeIn } from './db-util.ts';
import { runGit, safeRefPart } from './git.ts';
import { preserveIndex, preservedLocalFiles, switchTrees, verifyTarget } from './restore-git.ts';

/** 检查点都放在这个前缀下：git branch 看不到，也不会被推送到远端。 */
export const CHECKPOINT_REF_PREFIX = 'refs/marina/checkpoints';

/** 检查点是 Ruddan 自己造的对象，署名固定，不依赖用户有没有配置 git 身份。 */
const IDENTITY: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: 'Ruddan',
  GIT_AUTHOR_EMAIL: 'marina@localhost',
  GIT_COMMITTER_NAME: 'Ruddan',
  GIT_COMMITTER_EMAIL: 'marina@localhost',
};

export interface Checkpoint {
  threadId: string;
  indexTree?: string;
  turnId?: string;
  seq: number;
  ref: string;
  commit: string;
  tree: string;
  /** 捕获时用户分支所在的提交。仓库还没有任何提交时为 null。 */
  headCommit: string | null;
  label: string | null;
  /** 相对用户分支改了几个文件。 */
  filesChanged: number;
  createdAt: number;
  rolledBackAt: number | null;
}

export type CaptureResult =
  | { ok: true; skipped: false; checkpoint: Checkpoint }
  /** 工作树相对用户分支没有任何变化，没有东西可存。 */
  | { ok: true; skipped: true; reason: 'no-changes'; tree: string; headCommit: string }
  | { ok: false; code: 'not-a-worktree' | 'git-failed'; message: string };

export type RollbackResult =
  | { ok: true; restored: Checkpoint; backup: Checkpoint }
  | {
      ok: false;
      code: 'provider-cannot-rollback' | 'shared-worktree' | 'not-found' | 'not-a-worktree' | 'preserve-failed' | 'git-failed' | 'verify-failed';
      message: string;
    };

export interface RollbackOptions {
  beforeApply?: (backup: Checkpoint) => void;
  afterApply?: () => void;
  /** 提供方能不能把它那一侧的对话也回滚到这个点（FR-WS-06）。 */
  providerCanRollback: boolean;
  /**
   * 这个工作树是多个线程共用的（线程直接跑在项目根）。回滚会连带撤掉别的线程的改动，
   * 必须由调用方明确放行。
   */
  shared: boolean;
  /** 人已经确认过要回滚一个共用的工作树。 */
  allowShared?: boolean;
}

interface CheckpointRow {
  thread_id: string;
  index_tree: string | null;
  turn_id: string | null;
  seq: number;
  ref: string;
  commit_id: string;
  tree: string;
  head_commit: string | null;
  label: string | null;
  files_changed: number;
  created_at: number;
  rolled_back_at: number | null;
}

const SELECT =
  'SELECT thread_id, turn_id, seq, ref, commit_id, tree, index_tree, head_commit, label, files_changed, created_at, rolled_back_at FROM checkpoints';

function toCheckpoint(row: CheckpointRow): Checkpoint {
  return {
    threadId: row.thread_id,
    ...(row.index_tree ? { indexTree: row.index_tree } : {}),
    ...(row.turn_id !== null ? { turnId: row.turn_id } : {}),
    seq: row.seq,
    ref: row.ref,
    commit: row.commit_id,
    tree: row.tree,
    headCommit: row.head_commit,
    label: row.label,
    filesChanged: row.files_changed,
    createdAt: row.created_at,
    rolledBackAt: row.rolled_back_at,
  };
}

function splitZ(output: string): string[] {
  return output.split('\0').filter((item) => item !== '');
}

/** 这个目录所在仓库的顶层目录。检查点总是针对整棵工作树。 */
export function worktreeTop(dir: string): string {
  if (!isAbsolute(dir)) throw new Error(`工作目录必须是绝对路径：${dir}`);
  return runGit(dir, ['rev-parse', '--show-toplevel']).trim();
}

function headCommit(top: string): string | null {
  const out = runGit(top, ['rev-parse', '--verify', '--quiet', 'HEAD'], { okCodes: [1] }).trim();
  return out === '' ? null : out;
}

function treeOf(top: string, commit: string): string {
  return runGit(top, ['rev-parse', `${commit}^{tree}`]).trim();
}

function hasCommit(top: string, commit: string): boolean {
  return runGit(top, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], { okCodes: [1] }).trim() !== '';
}

/**
 * 用一份临时索引算出工作树当前对应的树对象：被跟踪文件的改动与删除、未跟踪且没被忽略的新文件都算在内。
 * 用户自己的暂存区不受影响。
 */
function workTreeOf(top: string, exclude: readonly string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'marina-capture-'));
  const indexFile = join(dir, 'index');
  try {
    // 用户可能用 add -f 跟踪了被忽略的文件，又在暂存后编辑。只从 HEAD 起步会漏掉后一次编辑。
    // 只移入跟踪关系和对象号，避免复制了索引的旧 stat 缓存后漏掉同秒、等长编辑。
    const entries = runGit(top, ['ls-files', '--stage', '-z']);
    if (entries.includes('\uFFFD')) throw new Error('Git 索引包含当前无法还原的路径');
    if (entries) runGit(top, ['update-index', '-z', '--index-info'], { indexFile, input: entries });
    const paths = exclude.length ? ['--pathspec-from-file=-', '--pathspec-file-nul'] : ['--', '.'];
    const input = exclude.length ? '.\0' + exclude.map(path => ':(top,exclude,literal)' + path + '\0').join('') : undefined;
    runGit(top, ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', 'add', '-A', ...paths],
      { indexFile, timeoutMs: 300_000, input });
    return runGit(top, ['write-tree'], { indexFile }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 只保留最近一轮的起点，独立于用户可回滚的回合结束检查点。
export function beginReviewTurn(db: Db, id: string, turn: number, cwd: string): void {
  let head, tree;
  try {
    const top = worktreeTop(cwd);
    if (realpathSync(top) !== realpathSync(cwd)) return;
    head = headCommit(top);
    tree = workTreeOf(top);
    runGit(top, ['update-ref', 'refs/marina/turn-start/' + safeRefPart(id), tree]);
  } catch {
    // 非 Git 目录或捕获失败时仍可对话。审查查询核对轮次，不能回退到旧起点。
    return;
  }
  db.raw.prepare('INSERT OR REPLACE INTO review_turn(thread_id,turn,start_tree,start_head) VALUES(?,?,?,?)')
    .run(id, turn, tree, head);
}

export function endReviewTurn(db: Db, id: string, turn: number, result: CaptureResult): void {
  if (!result.ok) return;
  if (!result.skipped) {
    db.raw.prepare('UPDATE checkpoints SET turn_id = ? WHERE thread_id = ? AND seq = ?')
      .run(String(turn), id, result.checkpoint.seq);
  }
  const end = result.skipped ? result : result.checkpoint;
  db.raw.prepare('UPDATE review_turn SET end_tree=?, end_head=? WHERE thread_id=? AND turn=? AND end_tree IS NULL')
    .run(end.tree, end.headCommit, id, turn);
}

function countChangedFiles(top: string, head: string | null, tree: string): number {
  if (head === null) return splitZ(runGit(top, ['ls-tree', '-r', '-z', '--name-only', tree])).length;
  return splitZ(runGit(top, ['diff', '--name-only', '-z', head, tree])).length;
}

export class Checkpoints {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, deps: { now?: () => number } = {}) {
    this.db = db;
    this.now = deps.now ?? Date.now;
  }

  get(threadId: string, seq: number): Checkpoint | null {
    const row = this.db.raw.prepare(`${SELECT} WHERE thread_id = ? AND seq = ?`).get(threadId, seq) as
      | CheckpointRow
      | undefined;
    return row === undefined ? null : toCheckpoint(row);
  }

  /**
   * 某个线程的全部检查点，按先后排列。
   * 给了仓库目录时只列提交还在仓库里的那些；不给时照实列出全部记录。
   */
  list(threadId: string, repoDir?: string): Checkpoint[] {
    const rows = this.db.raw
      .prepare(`${SELECT} WHERE thread_id = ? ORDER BY seq`)
      .all(threadId) as unknown as CheckpointRow[];
    const checkpoints = rows.map(toCheckpoint);
    if (!checkpoints.length || repoDir === undefined) return checkpoints;
    let top: string;
    try {
      top = worktreeTop(repoDir);
    } catch {
      return [];
    }
    // 对整页批量核对，避免每一个旧回合都要启动一次 Git。
    const commits = checkpoints.map(checkpoint => checkpoint.commit).filter(id => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id));
    const output = runGit(top, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
      env: { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' }, input: commits.join('\n') + '\n',
    });
    const present = new Set(output.split('\n'));
    return checkpoints.filter(checkpoint => present.has(checkpoint.commit + ' commit'));
  }

  latest(threadId: string): Checkpoint | null {
    const row = this.db.raw
      .prepare(`${SELECT} WHERE thread_id = ? ORDER BY seq DESC LIMIT 1`)
      .get(threadId) as CheckpointRow | undefined;
    return row === undefined ? null : toCheckpoint(row);
  }

  /**
   * 把工作树的当前状态存成一个检查点。
   * 相对用户分支没有任何变化时不存（allowEmpty 为 true 时除外，例如回滚前的备份）。
   */
  capture(threadId: string, worktreeDir: string, options: { label?: string; allowEmpty?: boolean; exclude?: readonly string[] } = {}): CaptureResult {
    const at = this.now();
    safeRefPart(threadId);
    let top: string;
    try {
      top = worktreeTop(worktreeDir);
    } catch (error) {
      return { ok: false, code: 'not-a-worktree', message: `这个目录不在 Git 工作树里：${describe(error)}` };
    }
    try {
      const head = headCommit(top);
      const tree = workTreeOf(top, options.exclude);
      if (head !== null && options.allowEmpty !== true && tree === treeOf(top, head)) {
        return { ok: true, skipped: true, reason: 'no-changes', tree, headCommit: head };
      }
      const args = ['commit-tree', tree];
      if (head !== null) args.push('-p', head);
      args.push('-m', `Ruddan checkpoint ${threadId}`);
      const commit = runGit(top, args, { env: IDENTITY }).trim();
      const filesChanged = countChangedFiles(top, head, tree);
      const checkpoint = writeIn(this.db, () => {
        const last = this.db.raw
          .prepare('SELECT seq FROM checkpoints WHERE thread_id = ? ORDER BY seq DESC LIMIT 1')
          .get(threadId) as { seq: number } | undefined;
        const seq = (last?.seq ?? 0) + 1;
        const ref = `${CHECKPOINT_REF_PREFIX}/${threadId}/${seq}`;
        // 先落下引用再记一行：万一记行失败，多出来的只是一个没人引用的检查点，不会出现指向空气的记录。
        runGit(top, ['update-ref', ref, commit]);
        this.db.raw
          .prepare(
            'INSERT INTO checkpoints (thread_id, seq, ref, commit_id, tree, head_commit, label, files_changed, created_at, rolled_back_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)',
          )
          .run(threadId, seq, ref, commit, tree, head, options.label ?? null, filesChanged, at);
        return { threadId, seq, ref, commit, tree, headCommit: head, label: options.label ?? null, filesChanged, createdAt: at, rolledBackAt: null } satisfies Checkpoint;
      });
      return { ok: true, skipped: false, checkpoint };
    } catch (error) {
      return { ok: false, code: 'git-failed', message: describe(error) };
    }
  }

  /**
   * 回滚到一个检查点（FR-WS-06）。提供方回滚不了它的对话时，在改动任何文件之前就拒绝。
   * 真正动手之前先把当前状态另存一份，所以回滚本身也是可以再回滚的。
   */
  rollback(threadId: string, worktreeDir: string, seq: number, options: RollbackOptions): RollbackResult {
    if (options.providerCanRollback !== true) {
      return {
        ok: false,
        code: 'provider-cannot-rollback',
        message: '这个提供方没法把对话回滚到之前的位置，所以没有改动任何文件。可以换一个支持回滚的提供方，或新建线程。',
      };
    }
    if (options.shared && options.allowShared !== true) {
      return {
        ok: false,
        code: 'shared-worktree',
        message: '这个线程直接跑在项目目录里，工作树是和其他线程共用的。回滚会连带撤掉别的线程的改动，需要明确确认。',
      };
    }
    const target = this.get(threadId, seq);
    if (target === null) return { ok: false, code: 'not-found', message: '没有这个检查点' };
    let top: string;
    try {
      top = worktreeTop(worktreeDir);
    } catch (error) {
      return { ok: false, code: 'not-a-worktree', message: `这个目录不在 Git 工作树里：${describe(error)}` };
    }
    if (!hasCommit(top, target.commit)) {
      return { ok: false, code: 'not-found', message: '这个检查点的内容已经不在仓库里了（可能被 git gc 清理过）' };
    }

    let ignored: string[], exclude: string[];
    try {
      ignored = verifyTarget(top, target);
      const saved = this.db.raw.prepare('SELECT ignored_paths FROM checkpoints WHERE thread_id=? AND seq=?')
        .get(threadId, seq)?.ignored_paths;
      exclude = typeof saved === 'string' ? preservedLocalFiles(top, JSON.parse(saved)) : [];
    }
    catch (error) { return { ok: false, code: 'preserve-failed', message: '未改动工作树。' + describe(error) }; }
    const backup = this.capture(threadId, top, { label: `rollback-backup:${seq}`, allowEmpty: true, exclude });
    if (!backup.ok || backup.skipped) {
      return { ok: false, code: 'preserve-failed', message: `回滚前没能把当前状态另存一份，所以什么都没改：${backup.ok ? '没有可保存的变化' : backup.message}` };
    }

    const indexFile = join(tmpdir(), `marina-index-${randomUUID()}`);
    try {
      const indexTree = preserveIndex(top, backup.checkpoint);
      backup.checkpoint.indexTree = indexTree;
      this.db.raw.prepare('UPDATE checkpoints SET index_tree = ?, ignored_paths = ? WHERE thread_id = ? AND seq = ?')
        .run(indexTree, ignored.length ? JSON.stringify(ignored) : null, threadId, backup.checkpoint.seq);
      verifyTarget(top, target);
      options.beforeApply?.(backup.checkpoint);
      const actual = switchTrees(top, backup.checkpoint, target, indexFile);
      if (actual !== target.tree) {
        return {
          ok: false,
          code: 'verify-failed',
          message: `回滚后的工作树和检查点对不上（期望 ${target.tree.slice(0, 12)}，实际 ${actual.slice(0, 12)}）。回滚前的状态已存为第 ${backup.checkpoint.seq} 号检查点。`,
        };
      }
      writeIn(this.db, () => {
        this.db.raw.prepare('UPDATE checkpoints SET rolled_back_at = ? WHERE thread_id = ? AND seq = ?').run(this.now(), threadId, seq);
        options.afterApply?.();
      });
      return { ok: true, restored: { ...target, rolledBackAt: this.now() }, backup: backup.checkpoint };
    } catch (error) {
      return {
        ok: false,
        code: 'git-failed',
        message: `回滚中途出错，工作树可能只恢复了一部分。回滚前的状态已存为第 ${backup.checkpoint.seq} 号检查点。${describe(error)}`,
      };
    } finally {
      rmSync(indexFile, { force: true });
    }
  }
}
