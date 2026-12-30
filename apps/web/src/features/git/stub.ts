import type { StubMethods, StubWorld, WorktreeInfo } from '../../lib/transport.ts';

function present(tree: WorktreeInfo): WorktreeInfo {
  if (tree.status !== 'merged') return { ...tree, cleanupBlocked: 'unmerged' };
  return { ...tree, cleanupVersion: 'demo-' + tree.threadId };
}

/** 演示状态也只允许清理用户确认的已合并工作树。 */
export function createWorktreeStub(world: StubWorld): Partial<StubMethods> {
  return {
    'git.worktrees': ({ threadId }) => ({
      worktrees: world.worktrees.filter(tree => threadId === undefined || tree.threadId === threadId).map(present),
    }),
    'git.cleanupWorktree': ({ threadId, confirm, expectedVersion }) => {
      const tree = world.worktrees.find(item => item.threadId === threadId);
      if (!tree) throw new Error('这个工作树不存在');
      if (confirm !== true || tree.status !== 'merged' || tree.cleanupBlocked || expectedVersion !== present(tree).cleanupVersion) {
        throw new Error('请刷新后确认要清理的工作树');
      }
      world.worktrees = world.worktrees.filter(item => item.threadId !== threadId);
      const thread = world.threads.find(item => item.id === threadId);
      if (thread) thread.branch = null;
      return {};
    },
  };
}
