import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '@marina/git-core';
import type { AppContext } from '../rpc.ts';
import { checkoutKey } from '../workspace/checkout.ts';
import { readGit, runGit } from '../workspace/git.ts';
import { stamp } from '../workspace/restore-git.ts';

const inProgress = ['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
  'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START'];
export const objectID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** 用回合结束树构建独立索引。不能复用用户索引的 stat 缓存，等长的内容变化也要识别。 */
async function matchesTree(root: string, tree: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ruddan-race-'));
  const indexFile = join(dir, 'index');
  try {
    // 这份临时索引不属于用户的工作区。读取期间不执行项目钩子，也不写用户索引。
    runGit(root, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      '-c', 'core.sparseCheckout=false', 'read-tree', tree], {
      indexFile, env: { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
    });
    const opts = { cwd: root, reviewRead: true, reviewIndex: indexFile };
    await git(['diff', '--quiet', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--'], opts);
    return !(await git(['ls-files', '--others', '--exclude-standard', '-z'], opts)).stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function identity(ctx: AppContext, id: string, head: string, tree: string) {
  const core = ctx.orchestrator;
  const child = core.getThread(id);
  const record = core.modules.workspace.getWorktree(id);
  if (!child || child.isArchived || child.workspace !== 'worktree' || child.status === 'running' || child.status === 'waiting' ||
      !record || record.removedAt !== null || record.archivedAt !== null || !record.ready ||
      record.projectRoot !== child.projectId || record.path !== child.cwd || record.branch !== child.branch ||
      !record.checkoutKey || record.checkoutKey !== checkoutKey(record.path)) return null;
  const turn = core.store.db.raw.prepare(
    'SELECT r.turn, r.start_head FROM review_turn r JOIN threads t ON t.id=r.thread_id AND t.turn_count=r.turn ' +
    'WHERE r.thread_id=? AND r.end_head=? AND r.end_tree=? AND NOT EXISTS (SELECT 1 FROM pending_checkpoints WHERE thread_id=r.thread_id)'
  ).get(id, head, tree);
  if (!turn) return null;
  return { path: record.path, project: record.projectRoot, branch: record.branch, key: record.checkoutKey,
    base: record.baseCommit, turn: turn.turn, start: turn.start_head };
}

async function state(root: string, branch: string, head: string) {
  const [admin, top, common, actual] = (await readGit(root, ['rev-parse', '--absolute-git-dir', '--show-toplevel',
    '--path-format=absolute', '--git-common-dir', 'HEAD'])).trimEnd().split('\n');
  if (!admin || !top || !common || actual !== head || realpathSync(top) !== realpathSync(root) ||
      inProgress.some(file => existsSync(join(admin, file))) ||
      (await readGit(root, ['symbolic-ref', 'HEAD'])).trim() !== 'refs/heads/' + branch) return null;
  const files = await readGit(root, ['ls-files', '--stage', '-v', '-z']);
  if (files.includes('\ufffd') || files.split('\0').some(row => row && !/^H (100644|100755|120000) [0-9a-f]+ 0\t/.test(row))) return null;
  return { common: realpathSync(common), index: stamp(files) };
}

/** 仅比较成功才返回摘要。把这个值纳入比较版本，捕捉仅暂存、目录重建和回合变化。 */
export async function winnerWorkspaceVersion(ctx: AppContext, childThreadId: string, head: string, tree: string): Promise<string | null> {
  if (!objectID.test(head) || !objectID.test(tree)) return null;
  try {
    const record = identity(ctx, childThreadId, head, tree);
    if (!record) return null;
    const { path, project, branch } = record;
    const before = await state(path, branch, head);
    if (!before || before.common !== realpathSync((await readGit(project, [
      'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim())) return null;
    if (!await matchesTree(path, tree)) return null;
    const after = await state(path, branch, head);
    if (after?.index !== before.index || after.common !== before.common ||
        stamp(record) !== stamp(identity(ctx, childThreadId, head, tree))) return null;
    return stamp(record, before, head, tree);
  } catch {
    // 目录、Git 或检查点不可读时，不能宣称仍是之前比较过的版本。
    return null;
  }
}
