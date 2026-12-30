/** 浏览器及离线副本共用的纯统计逻辑，不依赖 Node。 */
import type { FileDiff } from '@marina/contracts';

export type ChangeCategory = 'source' | 'test' | 'config' | 'doc' | 'mechanical';

export const LOCKFILES = /^(?:.*\/)?(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|Cargo\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|go\.sum|Gemfile\.lock|flake\.lock|composer\.lock|mix\.lock|pubspec\.lock|Podfile\.lock|packages\.lock\.json|gradle\.lockfile)$/;
const GENERATED_DIRS = /(?:^|\/)(?:node_modules|dist|build|out|target|vendor|\.next|coverage|__snapshots__|\.turbo|\.output)\//;

/** 一个文件属于哪一类。阅读顺序和提交信息的类型都按它来。 */
export function categorize(path: string, isBinary = false): ChangeCategory {
  if (isBinary || GENERATED_DIRS.test(path) || LOCKFILES.test(path) || /\.(?:min\.js|map|pb\.go|pb\.ts|g\.js)$/.test(path)) return 'mechanical';
  if (/(?:^|\/)(?:tests?|__tests__|specs?|testdata|fixtures)\//.test(path) || /\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/.test(path) || /(?:^|\/)test_[^/]+\.(?:py|go)$/.test(path)) return 'test';
  if (/\.(?:md|mdx|rst|txt)$/.test(path) || /(?:^|\/)docs?\//.test(path)) return 'doc';
  if (/\.(?:json|ya?ml|toml|ini|cfg|conf|xml)$/.test(path) || /(?:^|\/)(?:Dockerfile|Makefile|\.gitlab-ci\.yml|\.github|\.editorconfig|\.gitignore|\.prettierrc|\.eslintrc|tsconfig|babel\.config|vite\.config|vitest\.config|jest\.config)/.test(path)) {
    return 'config';
  }
  return 'source';
}

// ---------- 实际改了什么（FR-REV-04） ----------

export interface AreaSummary {
  area: string;
  files: number;
  additions: number;
  deletions: number;
}

export interface ChangeSummary {
  files: number;
  additions: number;
  deletions: number;
  /** 按顶层目录（根目录下的文件记为“.”）分组的改动量，从大到小。 */
  areas: AreaSummary[];
  /** 机械性改动的量：锁文件、生成物、二进制。它们通常不用逐行看。 */
  mechanical: { files: number; additions: number; deletions: number };
  /** 各类文件的数量。 */
  categories: Record<ChangeCategory, number>;
  /** 改了、但智能体的说明里没有提到的文件（机械性改动除外），按改动量从大到小。 */
  unmentioned: string[];
}

/** 说明里像路径或文件名的片段：`src/app.ts`、`./src/app.ts`、`README.md`、`app.test.ts`。 */
const PATH_LIKE = /[\w.@-]+(?:\/[\w.@-]+)*/g;

function mentionedPaths(notes: string) {
  const tokens = new Set<string>();
  const add = (path: string) => tokens.add(path.replace(/^\.\//, '').replace(/:\d+(?::\d+)?$/, ''));
  // 引号内保留空格和非 ASCII 路径。不要把带空格的路径拆成另一个文件的短名。
  const plain = notes.replace(/[`"'“「]([^`"'”」\n]+)[`"'”」]/gu, (_, path: string) => {
    add(path);
    return ' ';
  });
  for (const match of plain.matchAll(PATH_LIKE)) add(match[0].replace(/\.$/, ''));
  for (const path of plain.split(/[\s，。、；：()（）\[\]<>]+/u)) if (path) add(path);
  return tokens;
}

/** 不看智能体的说明，只看 diff，说出实际改了什么。 */
export function summarizeChanges(files: readonly Pick<FileDiff, 'path' | 'oldPath' | 'isBinary' | 'additions' | 'deletions'>[], agentNotes = ''): ChangeSummary {
  const categories: Record<ChangeCategory, number> = { source: 0, test: 0, config: 0, doc: 0, mechanical: 0 };
  const areas = new Map<string, AreaSummary>();
  const mechanical = { files: 0, additions: 0, deletions: 0 };
  const mentioned = mentionedPaths(agentNotes);
  const owners = new Map<string, string | null>();
  for (const file of files) {
    for (const path of [file.path, file.oldPath]) {
      if (!path) continue;
      const name = path.slice(path.lastIndexOf('/') + 1);
      owners.set(name, owners.has(name) && owners.get(name) !== file.path ? null : file.path);
    }
  }
  const named = (path: string) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return (path.includes('/') && mentioned.has(path)) || (!!owners.get(name) && mentioned.has(name));
  };
  const unmentioned: Array<{ path: string; size: number }> = [];

  for (const file of files) {
    const category = categorize(file.path, file.isBinary);
    categories[category] += 1;
    const slash = file.path.indexOf('/');
    const area = slash === -1 ? '.' : file.path.slice(0, slash);
    const entry = areas.get(area) ?? { area, files: 0, additions: 0, deletions: 0 };
    entry.files += 1;
    entry.additions += file.additions;
    entry.deletions += file.deletions;
    areas.set(area, entry);
    if (category === 'mechanical') {
      mechanical.files += 1;
      mechanical.additions += file.additions;
      mechanical.deletions += file.deletions;
    }
    if (category === 'mechanical') continue;
    if (!named(file.path) && !(file.oldPath && named(file.oldPath))) {
      unmentioned.push({ path: file.path, size: file.additions + file.deletions });
    }
  }

  return {
    files: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    areas: [...areas.values()].sort((left, right) => right.additions + right.deletions - (left.additions + left.deletions) || (left.area < right.area ? -1 : 1)),
    mechanical,
    categories,
    unmentioned: unmentioned.sort((left, right) => right.size - left.size || (left.path < right.path ? -1 : 1)).map((item) => item.path),
  };
}
