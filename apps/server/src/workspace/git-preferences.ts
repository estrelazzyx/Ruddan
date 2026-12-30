import type { GitDraftStyle, GitPreferencesSnapshot, ProjectGitPreferences } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { ProjectConfig } from './config.ts';

export const GIT_PREFERENCES_SCHEMA = [
  `CREATE TABLE project_git_preferences (
    project_root TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    branch_prefix TEXT,
    base_branch TEXT,
    commit_style TEXT NOT NULL CHECK (commit_style IN ('plain','conventional')),
    pr_style TEXT NOT NULL CHECK (pr_style IN ('plain','conventional'))
  )`,
  `ALTER TABLE project_git_preferences ADD COLUMN preselect_squash INTEGER NOT NULL DEFAULT 0 CHECK(preselect_squash IN (0,1))`,
];

type Row = {
  revision: number; branch_prefix: string | null; base_branch: string | null;
  commit_style: GitDraftStyle; pr_style: GitDraftStyle; preselect_squash: number;
};

export function projectGitOptions(db: Db, root: string): Pick<GitPreferencesSnapshot, 'preferences' | 'revision'> {
  const row = db.raw.prepare('SELECT * FROM project_git_preferences WHERE project_root=?').get(root) as Row | undefined;
  return {
    revision: row?.revision ?? 0,
    preferences: {
      branchPrefix: row?.branch_prefix ?? null, baseBranch: row?.base_branch ?? null,
      ...(row?.preselect_squash ? { preselectSquash: true } : {}),
      commitStyle: row?.commit_style ?? 'conventional', prStyle: row?.pr_style ?? 'conventional',
    },
  };
}

/** 不删除默认值所在的行，避免重置后旧窗口带着版本 0 覆盖新选择。 */
export function saveProjectGitOptions(db: Db, root: string, value: ProjectGitPreferences, revision: number): boolean {
  const values = [value.branchPrefix, value.baseBranch, value.commitStyle, value.prStyle,
    value.preselectSquash === undefined ? null : Number(value.preselectSquash)];
  const result = revision === 0
    ? db.raw.prepare(`INSERT INTO project_git_preferences
        (project_root,revision,branch_prefix,base_branch,commit_style,pr_style,preselect_squash)
        VALUES(?,1,?,?,?,?,COALESCE(?,0)) ON CONFLICT(project_root) DO NOTHING`).run(root, ...values)
    : db.raw.prepare(`UPDATE project_git_preferences SET branch_prefix=?,base_branch=?,commit_style=?,pr_style=?,
        preselect_squash=COALESCE(?,preselect_squash), revision=revision+1 WHERE project_root=? AND revision=?`).run(...values, root, revision);
  return result.changes === 1;
}

/** 只覆盖新工作树的分支和起点，绝不改变项目命令、批准记录或已有工作树。 */
export function worktreeOptions(db: Db, root: string, config: ProjectConfig): ProjectConfig {
  const { branchPrefix, baseBranch } = projectGitOptions(db, root).preferences;
  if (branchPrefix === null && baseBranch === null) return config;
  // 限定到本地分支。若之后分支已删除，不能退回同名标签或 HEAD。
  const from = baseBranch === null ? config.worktree.from : baseBranch === '' ? null : 'refs/heads/' + baseBranch;
  return { ...config, worktree: { ...config.worktree, branchPrefix: branchPrefix ?? config.worktree.branchPrefix, from } };
}
