export type GitDraftStyle = 'plain' | 'conventional';

export interface ProjectGitPreferences {
  /** null 沿用项目配置，空字符串表示不加前缀。 */
  branchPrefix: string | null;
  /** null 沿用项目配置，空字符串使用 HEAD，其余值必须是本地分支的短名称。 */
  baseBranch: string | null;
  commitStyle: GitDraftStyle;
  prStyle: GitDraftStyle;
  /** 仅预选压缩合并与移除智能体尾注，不授权执行。旧客户端省略时保留原设置。 */
  preselectSquash?: boolean;
}

export interface GitPreferencesSnapshot {
  projectRoot: string;
  revision: number;
  preferences: ProjectGitPreferences;
  projectPrefix: string;
  projectBase: string | null;
  currentBranch: string | null;
  branches: string[];
}

export function gitBranchPrefix(input: string): string | null {
  if (input === '') return '';
  const base = input.endsWith('/') ? input.slice(0, -1) : input;
  if (!base || base.length > 64 || base.startsWith('-') || base.includes('..') ||
      base.split('/').some(part => !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part) || part.endsWith('.') || part.endsWith('.lock'))) return null;
  return base + '/';
}

/** Git 不能同时保留 refs/heads/team 和 refs/heads/team/name。传入带末尾斜杠的规范前缀。 */
export function gitPrefixConflict(prefix: string | null, branches: readonly string[]): string | undefined {
  return prefix ? branches.find(name => prefix.startsWith(name + '/')) : undefined;
}

/** 设置中的预览和真正创建的分支共用同一套标题规则。 */
export function worktreeSlug(text: string): string {
  const slug = text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  return Array.from(slug).slice(0, 40).join('') || 'thread';
}
