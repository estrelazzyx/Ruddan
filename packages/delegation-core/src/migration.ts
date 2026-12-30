/**
 * 线程迁移（FR-THR-09、G-12）。
 *
 * 线程可以搬到另一个已链接的环境，连同未推送的提交与未提交的改动。
 * 搬之前先出一份计划，把「会保留什么、会丢失什么、什么留在原机」摆出来，由用户确认之后才执行：
 * 换了机器才发现东西没带过来，是标杆产品里用户抱怨最多的事之一。
 * - 两个环境之间必须有链接，方向是从所在环境到目标环境。
 * - 没推送的提交加未提交的改动超过体积上限时，先要求推送分支；未提交的改动本身就超过上限的搬不了。
 * - 被忽略的文件、本机的暂存、工作树目录留在原机。
 *
 * 这里只产出计划。怎么打包、怎么传、怎么在目标环境落下来，都归调用方。
 */
import type { Localized } from './i18n.ts';
import type { EnvironmentLink } from './links.ts';

export interface MigrationRepo {
  /** 当前分支；游离头指针时是 null，这时提交没有分支可以跟着走。 */
  branch: string | null;
  /** 没推送的提交数。没有上游的分支，算所有提交都没推送。 */
  unpushedCommits: number;
  /** 没推送的提交打包之后的大小，字节。 */
  unpushedBytes: number;
  /** 未提交的改动：已跟踪文件的变化与未跟踪的文件，不含被忽略的。 */
  uncommittedPaths: readonly string[];
  /** 未提交的改动打包之后的大小，字节。 */
  uncommittedBytes: number;
  /** 被忽略的文件（.gitignore、.git/info/exclude 等）。 */
  ignoredPaths: readonly string[];
  /** 本机的暂存条数（git stash）。 */
  stashCount: number;
}

export interface MigrationSource {
  environmentId: string;
  /** 线程所在的仓库；不在仓库里（临时线程）时是 null。 */
  repo: MigrationRepo | null;
  /** 所在环境的提供方支持会话恢复。 */
  canResume: boolean;
  /** 还在跑的后台任务与开发服务器的数量。 */
  runningTasks: number;
}

export interface MigrationTarget {
  environmentId: string;
  /** 目标环境上有没有这个仓库。 */
  hasRepo: boolean;
  /** 目标环境的提供方支持会话恢复。 */
  canResume: boolean;
}

export interface MigrationOptions {
  /** 没推送的提交加未提交的改动，超过这个字节数就先要求推送分支。 */
  maxBytes: number;
  /** 两个环境之间的链接；没有链接时是 null。方向必须是从所在环境到目标环境。 */
  link: EnvironmentLink | null;
}

/** 开始之前要做的事，按先后。`confirm` 永远排在最后：计划要给用户看过、确认之后才执行。 */
export type MigrationRequirement = 'link' | 'stop-tasks' | 'push-branch' | 'confirm';

export type MigrationBlockerCode = 'same-environment' | 'no-link' | 'detached-head' | 'too-large';

export type MigrationItemId =
  | 'branch'
  | 'unpushed-commits'
  | 'uncommitted'
  | 'ignored'
  | 'stashes'
  | 'worktree'
  | 'context'
  | 'running-tasks'
  | 'target-repo';

export interface MigrationItem {
  id: MigrationItemId;
  /** 这一项是什么。 */
  what: Localized;
  /** 具体是哪些：分支名、文件、数量、大小。 */
  detail: Localized;
}

export interface MigrationBlocker {
  code: MigrationBlockerCode;
  message: Localized;
}

export interface MigrationPlan {
  from: string;
  to: string;
  /** 现在能不能开始搬：没有搬不过去的坎。开始之前要做的事（requirements）仍然要做。 */
  ready: boolean;
  requirements: MigrationRequirement[];
  /** 搬不过去的坎；非空时 ready 一定是 false。 */
  blockers: MigrationBlocker[];
  /** 会跟着走的。 */
  preserved: MigrationItem[];
  /** 会丢的。 */
  lost: MigrationItem[];
  /** 按规则留在原机、不算丢的。 */
  staysBehind: MigrationItem[];
  bytes: { unpushed: number; uncommitted: number; total: number; limit: number };
  /** 永远是 true。 */
  needsConfirmation: true;
}

const t = (zh: string, en: string): Localized => ({ zh, en });

export const MIGRATION_REQUIREMENT_TEXT: Record<MigrationRequirement, Localized> = {
  link: t('先在两个环境之间建立链接', 'Create a link between the two environments first'),
  'stop-tasks': t('先停掉这个线程里还在跑的任务', 'Stop the tasks still running in this thread first'),
  'push-branch': t('要带过去的内容超过了上限，先推送分支', 'What would travel exceeds the size limit; push the branch first'),
  confirm: t('看过这份计划之后再确认迁移', 'Review this plan, then confirm the move'),
};

function assertCount(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) throw new TypeError(`${name}必须是不小于 0 的整数`);
}

function assertBytes(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`${name}必须是不小于 0 的数`);
}

function assertEnvironment(name: string, value: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError(`${name}不能为空`);
}

/** 大小写成带单位的短句，两种语言通用。 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit] ?? 'KB'}`;
}

function listing(items: readonly string[], max: number): Localized {
  const shown = items.slice(0, max);
  const rest = items.length - shown.length;
  return {
    zh: rest > 0 ? `${shown.join('、')}，另外 ${rest} 项` : shown.join('、'),
    en: rest > 0 ? `${shown.join(', ')}, and ${rest} more` : shown.join(', '),
  };
}

/**
 * 出一份迁移计划。纯函数：同样的输入得到同样的计划，不改任何状态，也不会开始搬。
 * 输入不合法（负数、空的环境标识）直接抛 TypeError，那是调用方的错，不该变成一份计划。
 */
export function planThreadMigration(source: MigrationSource, target: MigrationTarget, options: MigrationOptions): MigrationPlan {
  assertEnvironment('所在环境', source.environmentId);
  assertEnvironment('目标环境', target.environmentId);
  assertBytes('体积上限', options.maxBytes);
  assertCount('后台任务数', source.runningTasks);
  const repo = source.repo;
  if (repo !== null) {
    assertCount('未推送的提交数', repo.unpushedCommits);
    assertBytes('未推送的提交大小', repo.unpushedBytes);
    assertBytes('未提交的改动大小', repo.uncommittedBytes);
    assertCount('暂存条数', repo.stashCount);
  }

  const blockers: MigrationBlocker[] = [];
  const requirements: MigrationRequirement[] = [];
  const preserved: MigrationItem[] = [];
  const lost: MigrationItem[] = [];
  const staysBehind: MigrationItem[] = [];
  const unpushedBytes = repo?.unpushedBytes ?? 0;
  const uncommittedBytes = repo?.uncommittedBytes ?? 0;
  const total = unpushedBytes + uncommittedBytes;

  if (source.environmentId === target.environmentId) {
    // 本来就在这个环境上：没有可搬的东西，也不用再列别的。
    return {
      from: source.environmentId,
      to: target.environmentId,
      ready: false,
      requirements: ['confirm'],
      blockers: [{ code: 'same-environment', message: t('线程已经在这个环境上', 'The thread is already on this environment') }],
      preserved: [],
      lost: [],
      staysBehind: [],
      bytes: { unpushed: unpushedBytes, uncommitted: uncommittedBytes, total, limit: options.maxBytes },
      needsConfirmation: true,
    };
  }
  const link = options.link;
  const linked = link !== null && link.from === source.environmentId && link.to === target.environmentId;
  if (!linked) {
    blockers.push({
      code: 'no-link',
      message: t(
        `环境 ${source.environmentId} 与环境 ${target.environmentId} 之间没有链接`,
        `There is no link from ${source.environmentId} to ${target.environmentId}`,
      ),
    });
    requirements.push('link');
  }

  if (repo !== null) {
    if (repo.branch === null) {
      blockers.push({
        code: 'detached-head',
        message: t('仓库处在游离头指针上，提交没有分支可以跟着走。先建一个分支再迁移', 'The repository is on a detached HEAD, so the commits have no branch to travel with. Create a branch first'),
      });
    } else {
      preserved.push({ id: 'branch', what: t('分支', 'Branch'), detail: t(repo.branch, repo.branch) });
    }
    if (repo.unpushedCommits > 0) {
      preserved.push({
        id: 'unpushed-commits',
        what: t('没推送的提交', 'Unpushed commits'),
        detail: t(`${repo.unpushedCommits} 个，约 ${formatBytes(repo.unpushedBytes)}`, `${repo.unpushedCommits}, about ${formatBytes(repo.unpushedBytes)}`),
      });
    }
    if (repo.uncommittedPaths.length > 0) {
      preserved.push({
        id: 'uncommitted',
        what: t('未提交的改动', 'Uncommitted changes'),
        detail: listing(repo.uncommittedPaths, 8),
      });
    }
    // 超过上限：能靠推送分支解决的，就先要求推送；未提交的改动本身就超过上限的，推送了也带不走。
    if (uncommittedBytes > options.maxBytes) {
      blockers.push({
        code: 'too-large',
        message: t(
          `未提交的改动约 ${formatBytes(uncommittedBytes)}，超过上限 ${formatBytes(options.maxBytes)}。先提交并推送，或者舍掉一部分再迁移`,
          `The uncommitted changes are about ${formatBytes(uncommittedBytes)}, over the limit of ${formatBytes(options.maxBytes)}. Commit and push them, or drop some, before moving`,
        ),
      });
    } else if (total > options.maxBytes) {
      requirements.push('push-branch');
    }
    if (repo.ignoredPaths.length > 0) {
      staysBehind.push({
        id: 'ignored',
        what: t('被忽略的文件留在原机', 'Ignored files stay on this machine'),
        detail: listing(repo.ignoredPaths, 8),
      });
    }
    if (repo.stashCount > 0) {
      staysBehind.push({
        id: 'stashes',
        what: t('本机的暂存留在原机', 'Stashes stay on this machine'),
        detail: t(`${repo.stashCount} 条`, `${repo.stashCount} stash(es)`),
      });
    }
    staysBehind.push({
      id: 'worktree',
      what: t('工作树目录留在原机', 'The worktree directory stays on this machine'),
      detail: t('目标环境会重新检出，再应用带过去的内容', 'The target checks it out again and applies what travelled'),
    });
  }

  // 对话上下文：两边的提供方都支持恢复才带得过去。
  if (source.canResume && target.canResume) {
    preserved.push({
      id: 'context',
      what: t('对话上下文', 'Conversation context'),
      detail: t('到目标环境后接着这段对话', 'The conversation continues on the target'),
    });
  } else {
    lost.push({
      id: 'context',
      what: t('对话上下文带不过去', 'Conversation context does not travel'),
      detail: t('有一边的提供方不支持会话恢复，到目标环境要重新说明要做什么', 'One side does not support resuming sessions, so the work must be described again on the target'),
    });
  }
  if (source.runningTasks > 0) {
    requirements.push('stop-tasks');
    lost.push({
      id: 'running-tasks',
      what: t('正在跑的任务会停', 'Running tasks stop'),
      detail: t(`${source.runningTasks} 个后台任务或开发服务器`, `${source.runningTasks} background task(s) or dev server(s)`),
    });
  }
  if (!target.hasRepo && repo !== null) {
    preserved.push({
      id: 'target-repo',
      what: t('目标环境的仓库', 'Repository on the target'),
      detail: t('目标环境还没有这个仓库，搬过去时先克隆', 'The target does not have this repository yet; it is cloned during the move'),
    });
  }

  requirements.push('confirm');
  return {
    from: source.environmentId,
    to: target.environmentId,
    ready: blockers.length === 0,
    requirements,
    blockers,
    preserved,
    lost,
    staysBehind,
    bytes: { unpushed: unpushedBytes, uncommitted: uncommittedBytes, total, limit: options.maxBytes },
    needsConfirmation: true,
  };
}
