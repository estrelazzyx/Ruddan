import type { Db } from '../db.ts';
import type { KernelCommand } from '../validate.ts';
import type { Core } from './core.ts';

export function initSideChats(db: Db) {
  db.ensureSchema('side-chats', [`
    CREATE TABLE side_chats (
      id TEXT PRIMARY KEY REFERENCES threads(id),
      parent TEXT NOT NULL REFERENCES threads(id),
      by_parent INTEGER NOT NULL DEFAULT 0,
      CHECK(id <> parent)
    );
    CREATE INDEX side_by_parent ON side_chats(parent);
  `]);
}

export function sideConstraint(core: Core, command: KernelCommand): string | undefined {
  if (!('threadId' in command)) return;
  // 即便原工作树路径后来被复用，仍只认原工作树登记。
  const id = command.threadId;
  const raw = core.store.db.raw;
  if (command.type === 'thread.archive' && command.archived !== false) {
    const busy = raw.prepare(
      'SELECT 1 FROM side_chats s JOIN delegation_holds h ON s.id=h.parent WHERE s.parent=? LIMIT 1'
    ).get(id);
    if (busy) return '请先停止或核实侧边聊天中的委派任务。';
    return;
  }
  if (!['thread.send','thread.steer','thread.retry','thread.switchProvider','thread.archive','thread.setMode'].includes(command.type)) return;
  const side = raw.prepare('SELECT parent FROM side_chats WHERE id=?').get(id);
  if (!side) return;
  const parent = core.store.getThread(String(side.parent));
  if (!parent || parent.isArchived || (parent.workspace === 'worktree' &&
      core.modules.workspace.getWorktree(parent.id)?.path !== parent.cwd)) return '主对话已归档或工作树已移除。';
}
