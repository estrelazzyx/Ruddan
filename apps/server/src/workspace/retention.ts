import { createHash } from 'node:crypto';
import { DEFAULT_WORKTREE_KEEP_DAYS, RpcError, type EnvironmentSettings, type WorktreeInfo } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { Core } from '../orchestrator/core.ts';
import { checkoutKey } from './checkout.ts';
import { cleanupArchived } from './cleanup.ts';
import { runCheckoutGit } from './git.ts';
import { getWorktree, type WorktreeRecord } from './worktrees.ts';

const DAY = 86_400_000;
type Rule = { mode: 'autoOnMerge' | 'keepDays'; days: number };
type Intent = Rule & { thread_id: string; worktree_id: string; head: string; eligible_at: number; intent: string };

function rule(settings: EnvironmentSettings): Rule | null {
  if (settings.worktreeCleanup === 'autoOnMerge') return { mode: 'autoOnMerge', days: 0 };
  const days = settings.keepDays ?? DEFAULT_WORKTREE_KEEP_DAYS;
  return settings.worktreeCleanup === 'keepDays' && Number.isInteger(days) && days >= 1 && days <= 365
    ? { mode: 'keepDays', days } : null;
}

export function archiveOffer(settings: EnvironmentSettings, tree: WorktreeRecord, head?: string): WorktreeInfo['archiveCleanup'] {
  const current = rule(settings);
  if (!current || !head || !tree.checkoutKey || !tree.mergeRef || !tree.baseCommit) return undefined;
  const version = createHash('sha256').update(JSON.stringify([
    tree.threadId, tree.id, tree.checkoutKey, tree.path, tree.branch, tree.mergeRef, tree.baseCommit, head, current.mode, current.days,
  ])).digest('hex');
  return current.mode === 'keepDays' ? { mode: current.mode, days: current.days, version }
    : { mode: current.mode, days: null, version };
}

function sourceHead(tree: WorktreeRecord): string | undefined {
  try {
    if (!tree.checkoutKey || tree.checkoutKey !== checkoutKey(tree.path)) return;
    if (runCheckoutGit(tree.path, ['symbolic-ref', '--quiet', 'HEAD']).trim() !== 'refs/heads/' + tree.branch) return;
    const [head, branch] = runCheckoutGit(tree.path, ['rev-parse', '--revs-only', '--end-of-options',
      'HEAD', 'refs/heads/' + tree.branch]).trim().split('\n');
    if (!head || head !== branch || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return;
    return head;
  } catch { return; }
}

/**
 * 每次归档都是独立决定。与线程状态共用事务，取消归档立即撤销；旧版数据不推测为同意。
 * 不登记操作系统任务。服务启动和运行中的检查都只读取仍有效的计划。
 */
export class WorktreeRetention {
  private readonly db: Db;
  private readonly running = new Map<string, Promise<void>>();
  private sweep: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closing = false;

  constructor(db: Db) { this.db = db; }

  private read(threadId: string): Intent | undefined {
    return this.db.raw.prepare('SELECT * FROM worktree_retention WHERE thread_id = ?').get(threadId) as Intent | undefined;
  }

  pending(threadId: string): WorktreeInfo['pendingCleanup'] {
    const entry = this.read(threadId);
    if (entry) return { mode: entry.mode, eligibleAt: entry.eligible_at };
  }

  /** 和设置不一致的计划只能取消，不能自动换成另一种更早或更宽松的清理。 */
  reconcile(settings: EnvironmentSettings): void {
    const current = rule(settings);
    if (current) this.db.raw.prepare('DELETE FROM worktree_retention WHERE mode <> ? OR days <> ?').run(current.mode, current.days);
    else this.db.raw.prepare('DELETE FROM worktree_retention').run();
  }

  record(core: Core, input: { threadId: string; archived?: boolean; keepWorktree?: boolean;
    expectedCleanup?: string; commandId: string }, at: number): 'conflict' | 'check' | 'done' {
    const { threadId, expectedCleanup } = input;
    const archived = input.archived !== false;
    const settings = core.settings();
    const selected = archived && !input.keepWorktree ? rule(settings) : null;
    const tree = getWorktree(this.db, threadId);
    const head = selected && tree ? sourceHead(tree) : undefined;
    const offer = tree && head ? archiveOffer(settings, tree, head) : undefined;
    if (expectedCleanup && offer?.version !== expectedCleanup) return 'conflict';
    this.db.raw.prepare('DELETE FROM worktree_retention WHERE thread_id = ?').run(threadId);
    if (!tree) return 'done';
    this.db.raw.prepare('UPDATE worktrees SET archived_at = ? WHERE id = ? AND removed_at IS NULL').run(archived ? at : null, tree.id);
    if (!selected || !offer || !head) return 'done';
    this.db.raw.prepare(
      'INSERT INTO worktree_retention(thread_id, worktree_id, intent, mode, days, eligible_at, head) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(threadId, tree.id, input.commandId, selected.mode, selected.days, at + selected.days * DAY, head);
    return selected.mode === 'autoOnMerge' ? 'check' : 'done';
  }

  start(core: Core, periodMs = 60_000): void {
    if (this.closing || this.timer) return;
    this.reconcile(core.settings());
    const poll = () => {
      void this.checkDue(core).catch(() => console.error('[marina] 未能核对已归档工作树，稍后重试'));
    };
    this.timer = setInterval(poll, periodMs);
    this.timer.unref();
    poll();
  }

  /** 一个服务最多一轮后台核对，按目录串行，避免大量项目同时启动 Git。 */
  checkDue(core: Core): Promise<void> {
    if (this.closing) return Promise.resolve();
    if (this.sweep) return this.sweep;
    const run = async () => {
      const rows = this.db.raw.prepare('SELECT thread_id FROM worktree_retention WHERE eligible_at <= ? ORDER BY eligible_at, thread_id')
        .all(core.now()) as { thread_id: string }[];
      for (const row of rows) {
        if (this.closing) return;
        await this.check(core, row.thread_id);
      }
    };
    this.sweep = run().finally(() => { this.sweep = null; });
    return this.sweep;
  }

  check(core: Core, threadId: string): Promise<void> {
    if (this.closing) return Promise.resolve();
    const entry = this.read(threadId);
    if (!entry || entry.eligible_at > core.now()) return Promise.resolve();
    const active = this.running.get(entry.intent);
    if (active) return active;
    const work = this.checkEntry(core, entry).finally(() => { this.running.delete(entry.intent); });
    this.running.set(entry.intent, work);
    return work;
  }

  private async checkEntry(core: Core, entry: Intent): Promise<void> {
    const tree = getWorktree(this.db, entry.thread_id);
    if (!tree || tree.id !== entry.worktree_id || tree.archivedAt === null) return;
    const archivedAt = tree.archivedAt;
    const stillDue = () => {
      if (this.closing) return false;
      const latest = this.read(entry.thread_id);
      const active = rule(core.settings());
      return latest?.intent === entry.intent && latest.head === entry.head && latest.worktree_id === tree.id &&
        latest.eligible_at === entry.eligible_at && entry.eligible_at === archivedAt + entry.days * DAY &&
        active?.mode === entry.mode && active.days === entry.days && entry.eligible_at <= core.now();
    };
    if (!stillDue()) return;
    try {
      await cleanupArchived(core, tree, { head: entry.head, expired: entry.mode === 'keepDays' }, stillDue);
      core.commit(entry.thread_id, [{ type: 'thread.worktreeRemoved' }]);
    } catch (error) {
      // 未合入、占用中、文件有改动等均留待下一次。切换分支或提交后不沿用旧授权。
      if (!(error instanceof RpcError && error.code === 'conflict')) throw error;
      // 已核实的提交变化永久取消这一次计划。即使分支稍后又指回旧提交，也不能复用旧决定。
      if (error.data === 'archive-head-changed' && !this.closing) {
        this.db.raw.prepare('DELETE FROM worktree_retention WHERE thread_id = ? AND intent = ?')
          .run(entry.thread_id, entry.intent);
      }
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.allSettled([this.sweep, ...this.running.values()]);
  }
}
