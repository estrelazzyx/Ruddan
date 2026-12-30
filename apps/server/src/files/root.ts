import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, normalize, resolve } from 'node:path';
import { RpcError } from '@marina/contracts';
import type { AppContext } from '../rpc.ts';
import { checkoutKey, within } from '../workspace/checkout.ts';
import { holdWorkspace } from '../workspace/usage.ts';

export type FileRoot = { path: string; excluded: ReadonlySet<string>; git: boolean };

export function unavailable(): never {
  throw new RpcError('not_found', '文件不存在或不可预览');
}

async function hasGit(dir: string) {
  for (let parent = dir; ; parent = dirname(parent)) {
    try {
      const marker = await lstat(join(parent, '.git'));
      if (marker.isSymbolicLink() || (!marker.isFile() && !marker.isDirectory())) unavailable();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unavailable();
    }
    if (parent === dirname(parent)) return false;
  }
}

// 根目录只能来自服务端已登记的项目或当前对话的工作树。未绑定项目的临时对话没有文件权限。
function scope(ctx: AppContext, id: string) {
  const { store, modules: { workspace } } = ctx.orchestrator;
  const thread = store.getThread(id);
  if (!thread) throw new RpcError('not_found', '对话不存在');
  const project = thread.projectId && ctx.projects.byRoot(thread.projectId)?.root;
  if (!project) throw new RpcError('unsupported', '请先打开有项目的对话');
  const root = normalize(thread.cwd);
  if (root === dirname(root) || root !== resolve(root)) unavailable();
  let ownTree: string | undefined;
  if (thread.workspace === 'worktree') {
    const record = workspace.getWorktree(id);
    ownTree = record?.id;
    if (!record || record.path !== thread.cwd || record.projectRoot !== project ||
        !record.checkoutKey || checkoutKey(root) !== record.checkoutKey) {
      throw new RpcError('conflict', '对话的工作树已清理或改变');
    }
  } else if (root !== project) unavailable();

  const excluded = new Set<string>();
  const protect = (other: string) => {
    if (other !== root && within(root, other)) excluded.add(normalize(other));
  };
  const data = ctx.projects.realPath(ctx.getStatus().dataDir);
  if (data) {
    if (within(data, root) && thread.workspace !== 'worktree') unavailable();
    protect(data);
  }
  for (const p of ctx.projects.list()) protect(p.root);
  // 临时对话不会登记项目。只读取工作目录列，避免为了浏览文件把全部对话载入内存。
  for (const row of store.db.raw.prepare('SELECT DISTINCT cwd FROM threads WHERE project_root IS NULL').all()) {
    if (typeof row.cwd === 'string') protect(resolve(row.cwd));
  }
  for (const tree of workspace.listWorktrees()) {
    if (tree.id === ownTree) continue;
    if (within(tree.path, root)) unavailable();
    protect(tree.path);
  }
  return { path: root, excluded };
}

export async function withFiles<T>(ctx: AppContext, id: string, task: (root: FileRoot) => Promise<T>) {
  const release = holdWorkspace(ctx.orchestrator, id);
  try {
    const before = scope(ctx, id);
    const dir = await lstat(before.path, { bigint: true });
    if (!dir.isDirectory() || await realpath(before.path) !== before.path) unavailable();
    const result = await task({ ...before, git: await hasGit(before.path) });
    const after = scope(ctx, id);
    const current = await lstat(after.path, { bigint: true });
    if (after.path !== before.path || dir.ino !== current.ino || dir.dev !== current.dev ||
        await realpath(after.path) !== before.path || [...after.excluded].some(path => !before.excluded.has(path))) {
      throw new RpcError('conflict', '目录已改变，请刷新');
    }
    return result;
  } catch (error) {
    if (error instanceof RpcError) throw error;
    // 不把宿主机的绝对路径或文件系统错误原样传给设备。
    unavailable();
  } finally { release(); }
}
