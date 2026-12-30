import { gitBranchPrefix, gitPrefixConflict, RpcError, type GitPreferencesSnapshot, type ProjectGitPreferences } from '@marina/contracts';
import { GitError, Repo } from '@marina/git-core';
import { invalid, optionalInt, recordOf, textOf } from './params.ts';
import type { AppContext, Connection } from './rpc.ts';
import { loadProjectConfig } from './workspace/config.ts';
import { projectGitOptions, saveProjectGitOptions } from './workspace/git-preferences.ts';

function parsePreferences(raw: unknown, branches: string[]): ProjectGitPreferences {
  const input = recordOf(raw);
  if (Object.keys(input).some(k => !['branchPrefix', 'baseBranch', 'commitStyle', 'prStyle', 'preselectSquash'].includes(k))) invalid('未知的 Git 设置');
  const { branchPrefix, baseBranch, commitStyle, prStyle } = input;
  const prefix = typeof branchPrefix === 'string' && branchPrefix.length <= 65 ? gitBranchPrefix(branchPrefix) : null;
  if (branchPrefix !== null && prefix === null) invalid('分支前缀不合法，请检查各段的名称');
  const conflict = gitPrefixConflict(prefix, branches);
  if (conflict) invalid(`已有本地分支“${conflict}”，不能用它作为新分支的目录，请更换前缀`);
  if (baseBranch !== null && (typeof baseBranch !== 'string' || (baseBranch !== '' && !branches.includes(baseBranch)))) {
    invalid('请选择仍然存在的本地分支');
  }
  if (commitStyle !== 'plain' && commitStyle !== 'conventional') invalid('未知的提交说明风格');
  if (prStyle !== 'plain' && prStyle !== 'conventional') invalid('未知的 PR 描述风格');
  const { preselectSquash } = input;
  if (preselectSquash !== undefined && typeof preselectSquash !== 'boolean') invalid('压缩合并选项必须是布尔值');
  return { branchPrefix: prefix, baseBranch, commitStyle, prStyle, ...(preselectSquash !== undefined ? { preselectSquash } : {}) };
}

export async function gitPreferences(ctx: AppContext, conn: Connection, raw: unknown, save: boolean): Promise<GitPreferencesSnapshot> {
  if (conn.transport || conn.sessionId !== undefined || conn.restrictToThread !== undefined) {
    throw new RpcError('permission_denied', '只能在本机管理项目的 Git 设置');
  }
  const input = recordOf(raw);
  const keys = save ? ['projectRoot', 'preferences', 'expectedRevision'] : ['projectRoot'];
  if (Object.keys(input).some(k => !keys.includes(k))) invalid('未知的参数');
  const projectRoot = textOf(input, 'projectRoot', 4096);
  if (!ctx.projects.byRoot(projectRoot) || ctx.projects.realPath(projectRoot) !== projectRoot) {
    throw new RpcError('not_found', '请先打开已存在的项目目录');
  }
  let refs: Awaited<ReturnType<Repo['listBranches']>>;
  try {
    const repo = await Repo.open(projectRoot);
    if (ctx.projects.realPath(repo.root) !== projectRoot) throw new RpcError('unsupported', '请选择 Git 仓库的根目录');
    refs = await repo.listBranches();
  } catch (error) {
    if (error instanceof RpcError) throw error;
    if (error instanceof GitError && error.code === 'not-a-repository') throw new RpcError('unsupported', '这个目录不是 Git 仓库');
    throw new RpcError('unavailable', '暂时无法读取项目的本地分支');
  }
  if (ctx.projects.realPath(projectRoot) !== projectRoot) throw new RpcError('conflict', '项目目录已变化，请重新选择');
  const project = loadProjectConfig(projectRoot);
  if (!project.ok) throw new RpcError('invalid_params', '项目配置有误，请先检查 marina.json');
  const branches = refs.filter(r => !r.remote && !r.name.includes('\uFFFD')).map(r => r.name);
  const currentBranch = refs.find(r => r.current && !r.remote)?.name ?? null;
  const db = ctx.orchestrator.store.db;
  if (save) {
    const expected = optionalInt(input, 'expectedRevision', 0, Number.MAX_SAFE_INTEGER);
    if (expected === undefined) invalid('请先读取项目的 Git 设置');
    const prefs = parsePreferences(input.preferences, branches);
    if (!saveProjectGitOptions(db, projectRoot, prefs, expected)) throw new RpcError('conflict', '另一个窗口已修改设置，请刷新后重试');
  }
  return {
    projectRoot, ...projectGitOptions(db, projectRoot), currentBranch, branches,
    projectPrefix: project.config.worktree.branchPrefix, projectBase: project.config.worktree.from,
  };
}
