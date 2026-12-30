import { RpcError, type ThreadSummary } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { Core } from '../orchestrator/core.ts';
import { checkoutKey } from './checkout.ts';
import { canonicalProjectRoot } from './project-root.ts';
import { getWorktree, type WorktreeRecord } from './worktrees.ts';

/** 只接受主机保存的工作树编号。客户端不能指定路径或把别的线程的工作树当作自己的。 */
export type SharedTree = { parentId: string; worktreeId: string };

function matches(tree: WorktreeRecord, cwd: string, projectId: string | null) {
  return tree.ready && tree.path === cwd && tree.projectRoot === projectId && !!tree.checkoutKey &&
    checkoutKey(cwd) === tree.checkoutKey && canonicalProjectRoot(tree.projectRoot) === tree.projectRoot;
}

/** undefined 为非成员，null 为已失效成员。后者绝不能回退到项目根目录或同名的新目录。 */
export function memberTree(db: Db, id: string): WorktreeRecord | null | undefined {
  const member = db.raw.prepare('SELECT worktree_id FROM worktree_members WHERE thread_id=?').get(id);
  if (!member) return undefined;
  if (typeof member.worktree_id !== 'string') return null;
  const row = db.raw.prepare(`SELECT w.thread_id,t.cwd,t.project_root FROM worktrees w JOIN threads t ON t.id=?
    WHERE w.id=? AND t.workspace='worktree' AND w.removed_at IS NULL`).get(id, member.worktree_id);
  if (!row) return null;
  const tree = getWorktree(db, String(row.thread_id));
  return tree && tree.id === member.worktree_id && matches(tree, String(row.cwd), String(row.project_root)) ? tree : null;
}

export function requireSharedTree(core: Core, parent: ThreadSummary, expected?: string) {
  const tree = core.modules.workspace.getWorktree(parent.id);
  if (!tree || parent.isArchived || parent.workspace !== 'worktree' || tree.archivedAt !== null ||
      (expected !== undefined && tree.id !== expected)) {
    throw new RpcError('conflict', '主对话工作树已归档、清理或改变，请重新核对。');
  }
  if (!tree.ready) throw new RpcError('conflict', '请先在主对话完成工作树安装。');
  if (!matches(tree, parent.cwd, parent.projectId)) throw new RpcError('conflict', '主对话的工作树已改变。');
  return tree;
}

/** 与建线程同一个事务。程序解析期间父任务、目录或登记有变化则整笔撤销。 */
export function registerMember(core: Core, childId: string, share: SharedTree) {
  const parent = core.store.getThread(share.parentId);
  const child = core.store.getThread(childId);
  if (!parent || !child || child.cwd !== parent.cwd || child.projectId !== parent.projectId ||
      child.workspace !== 'worktree') throw new RpcError('conflict', '工作树与主对话不一致。');
  const tree = requireSharedTree(core, parent, share.worktreeId);
  core.store.db.raw.prepare('INSERT INTO worktree_members(thread_id,worktree_id) VALUES(?,?)').run(childId, tree.id);
}

/** 只有原工作树能清理和管理安装。使用方保持独立的会话及检查点，两端回滚都按共用处理。 */
export function sharedCheckout(db: Db, id: string) {
  return !!db.raw.prepare(`SELECT 1 FROM worktree_members
    WHERE thread_id=? OR worktree_id=(SELECT id FROM worktrees WHERE thread_id=? AND removed_at IS NULL) LIMIT 1`)
    .get(id,id);
}
