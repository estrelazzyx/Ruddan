import type { Locale } from '../../lib/i18n/index.ts';
import { formatBytes } from '../threads/shared/format.ts';
import type { TransportParams, WorktreeInfo } from '../../lib/transport.ts';

export function canRemove(tree: WorktreeInfo | null): tree is WorktreeInfo & { cleanupVersion: string } {
  return tree?.status === 'merged' && !tree.cleanupBlocked && !!tree.cleanupVersion;
}

/** 只发送确认时看到的版本，不在网络重试或页面刷新时替换成新的工作树。 */
export function confirmedCleanup(tree: WorktreeInfo): TransportParams<'git.cleanupWorktree'> {
  if (!canRemove(tree)) throw new Error('工作树状态不允许清理');
  return { threadId: tree.threadId, confirm: true, expectedVersion: tree.cleanupVersion };
}

export function worktreeSize(bytes: number, locale: Locale): string {
  if (bytes < 1024) return bytes.toLocaleString(locale) + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toLocaleString(locale, { maximumFractionDigits: 1 }) + ' KiB';
  return formatBytes(bytes, locale);
}
