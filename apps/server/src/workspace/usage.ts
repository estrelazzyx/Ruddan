import { realpathSync } from 'node:fs';
import type { WorktreeBlock } from '@marina/contracts';
import type { Core } from '../orchestrator/core.ts';
import { liveTerminalLocations } from '../terminal/store.ts';
import { canonicalProjectRoot } from './project-root.ts';
import { within } from './checkout.ts';
import type { WorktreeRecord } from './worktrees.ts';

// 启动终端、异步验证和仓库写入在落库前也占用工作树。嵌套任务分别释放。
const holds = new WeakMap<Core, Map<string, number>>();
export function workspaceHeld(core: Core, id: string): boolean {
  return holds.get(core)?.has(id) ?? false;
}
export function holdWorkspace(core: Core, id: string): () => void {
  const counts = holds.get(core) ?? new Map<string, number>();
  holds.set(core, counts);
  counts.set(id, (counts.get(id) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = counts.get(id) ?? 0;
    if (n > 1) counts.set(id, n - 1);
    else counts.delete(id);
  };
}

/** 同步取样。清理在最后一次取样到 git worktree remove 之间不把控制权交回事件循环。 */
export function currentUsage(core: Core) {
  const threads = core.store.listThreads({ includeArchived: true });
  const byId = new Map(threads.map(thread => [thread.id, thread]));
  const pending = new Set(core.store.listPendingEffects().map(row => row.threadId));
  for (const item of core.store.listOpenInboxItems()) pending.add(item.threadId);
  for (const [id, count] of core.modules.threads.queue.pendingCounts()) if (count) pending.add(id);
  const { db } = core.store;
  for (const row of db.raw.prepare('SELECT thread_id FROM pending_checkpoints').all()) pending.add(String(row.thread_id));
  const restoring = new Set(db.raw.prepare('SELECT thread_id FROM checkpoint_restores').all().map(r => String(r.thread_id)));
  const busy = (id: string) => core.usesWorkspace(id) || workspaceHeld(core, id) || pending.has(id) || restoring.has(id);
  const directories = threads.filter(thread => !thread.isArchived || busy(thread.id))
    .map(thread => ({ id: thread.id, cwd: canonicalProjectRoot(thread.cwd) }));
  const opened = liveTerminalLocations(db).map(t => ({ id: t.id, cwd: canonicalProjectRoot(t.cwd) }));
  function block(record: WorktreeRecord): WorktreeBlock | undefined {
    const id = record.threadId;
    const thread = byId.get(id);
    if (!thread || thread.workspace !== 'worktree' || thread.projectId !== record.projectRoot || thread.cwd !== record.path) {
      return 'ownership';
    }
    if (busy(id) || record.installStatus === 'running' || ['running', 'waiting'].includes(thread.status)) return 'busy';
    try {
      const root = realpathSync(record.path);
      if (opened.some(t => t.id === id || within(root, t.cwd))) return 'busy';
      if (directories.some(d => d.id !== id && within(root, d.cwd))) return 'shared';
    } catch { return 'unavailable'; }
    return undefined;
  }
  function restoreBlocked(id: string, root: string) {
    if (pending.has(id) || workspaceHeld(core, id) || opened.some(t => t.id === id || within(root, t.cwd))) return true;
    return directories.some(d => d.id !== id && within(root, d.cwd) &&
      (busy(d.id) || ['running', 'waiting'].includes(byId.get(d.id)?.status ?? '')));
  }
  return { byId, block, restoreBlocked };
}
