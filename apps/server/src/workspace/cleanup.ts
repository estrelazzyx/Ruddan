import { existsSync } from 'node:fs';
import { RpcError, type WorktreeBlock } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { Core } from '../orchestrator/core.ts';
import { inspectCheckout, unchanged } from './checkout.ts';
import { writeIn } from './db-util.ts';
import { runCheckoutGit } from './git.ts';
import { currentUsage } from './usage.ts';
import { getWorktree, type WorktreeRecord } from './worktrees.ts';

const REASONS: Record<WorktreeBlock, string> = {
  unknownBase: '无法核实创建时的基准分支与工作树身份',
  unmerged: '分支没有独立提交，或尚未合入创建时的基准分支',
  ownership: '工作树的目录、分支或管理归属已改变',
  unavailable: '无法完整核对工作树和 Git 状态',
  locked: '工作树已锁定，或仍有 Git 操作未结束',
  busy: '线程、终端、排队消息或后台任务仍在使用这个工作树',
  shared: '另一个线程或工作树也在使用这个目录',
  dirty: '目录有本地文件、未提交改动或无法核实的索引标记',
  localOnly: '只能在本机清理工作树',
};

/** 保留期例外只能来自刚复核过的归档计划。手动清理永远要求合并。 */
async function removeVerified(
  db: Db,
  record: WorktreeRecord,
  guard: (current: WorktreeRecord) => WorktreeBlock | undefined,
  expectedVersion?: string,
  retention?: { head: string; expired: boolean },
): Promise<WorktreeRecord> {
  const check = await inspectCheckout(record, undefined, retention);
  if (retention && check.head && check.head !== retention.head) {
    throw new RpcError('conflict', '归档后分支提交已改变，需要重新确认清理', 'archive-head-changed');
  }
  const current = getWorktree(db, record.threadId);
  if (!current || current.id !== record.id || current.path !== record.path || current.branch !== record.branch ||
    current.projectRoot !== record.projectRoot || current.mergeRef !== record.mergeRef || current.baseCommit !== record.baseCommit ||
    !current.checkoutKey || current.checkoutKey !== record.checkoutKey) {
    throw new RpcError('conflict', REASONS.ownership);
  }
  const blocked = guard(current) ?? check.blocked;
  if (blocked) throw new RpcError('conflict', REASONS[blocked]);
  if ((!check.merged && !retention?.expired) || !check.version || (expectedVersion !== undefined && expectedVersion !== check.version) ||
      !unchanged(current, check.version)) {
    throw new RpcError('conflict', '工作树或基准提交已变化，请刷新后重新确认');
  }
  // 从最终活动检查到 Git 删除之间不 await。只按登记的完整路径操作，不删除分支或清扫其他工作树。
  return writeIn(db, () => {
    const at = Date.now();
    const changed = db.raw.prepare('UPDATE worktrees SET removed_at = ?, ready = 0 WHERE id = ? AND removed_at IS NULL')
      .run(at, current.id);
    if (changed.changes !== 1) throw new RpcError('conflict', '工作树已变化，请刷新');
    try {
      runCheckoutGit(current.projectRoot, ['worktree', 'remove', '--', current.path]);
      if (existsSync(current.path)) throw new Error('目录仍存在');
    } catch {
      throw new RpcError('conflict', 'Git 未完成清理，请检查锁定状态、本地文件和目录权限后刷新');
    }
    return { ...current, ready: false, removedAt: at };
  });
}

export function removeMerged(
  db: Db, record: WorktreeRecord, guard: (current: WorktreeRecord) => WorktreeBlock | undefined, expectedVersion?: string,
) {
  return removeVerified(db, record, guard, expectedVersion);
}

export function cleanupThread(core: Core, record: WorktreeRecord, expectedVersion: string) {
  return removeMerged(core.store.db, record, current => {
    const usage = currentUsage(core);
    return usage.block(current);
  }, expectedVersion);
}

export function cleanupArchived(
  core: Core, record: WorktreeRecord, retention: { head: string; expired: boolean }, stillDue: () => boolean,
) {
  return removeVerified(core.store.db, record, current => {
    if (!stillDue()) return 'busy';
    const usage = currentUsage(core);
    if (!usage.byId.get(record.threadId)?.isArchived) return 'busy';
    return usage.block(current);
  }, undefined, retention);
}
