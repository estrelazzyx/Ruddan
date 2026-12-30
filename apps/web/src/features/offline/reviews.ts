import type { DiffSource, FileDiff, RpcResult } from '../../lib/transport.ts';

export const sources = [
  ['uncommitted', '未提交', 'Working tree'], ['staged', '已暂存', 'Staged'],
  ['turn', '本回合', 'This turn'], ['branch', '分支对比', 'Branch'], ['commits', '最近提交', 'Last commit'],
] as const;

export function reviewSource(query: URLSearchParams): DiffSource {
  return sources.find(([key]) => key === query.get('source'))?.[0] ?? 'uncommitted';
}

export function reviewPath(threadId: string, source: DiffSource, base: string | null) {
  const query = new URLSearchParams({ source });
  if (source === 'branch' && base) query.set('base', base);
  return '/review/' + encodeURIComponent(threadId) + '?' + query;
}

export interface SavedReview {
  path: string;
  title: string;
  source: DiffSource;
  savedAt: number;
  hash: string;
  branch: string | null;
  baseBranch: string | null;
  head: string | null;
  turn: number | null;
  additions: number;
  deletions: number;
  files: FileDiff[];
}

/** 只保留查看当前差异所需的字段。工作区根目录、远端、批注、验证日志不进入副本。 */
export function reviewSnapshot(data: RpcResult<'change.get'>, title: string, source: DiffSource, savedAt: number): SavedReview | null {
  const { pkg, hash, head, branch, baseBranch } = data;
  const files = pkg.diff.map(({ path, oldPath, status, additions, deletions, isBinary, hunks }) => ({
    path, oldPath, status, additions, deletions, isBinary,
    hunks: isBinary ? [] : hunks.map(({ oldStart, oldLines, newStart, newLines, lines }) => ({
      oldStart, oldLines, newStart, newLines,
      lines: lines.map(({ type, oldNo, newNo, text }) => ({ type, oldNo, newNo, text })),
    })),
  }));
  const snapshot = {
    path: reviewPath(pkg.threadId, source, baseBranch), title: title.slice(0, 200), source, savedAt,
    hash, head, branch, baseBranch, turn: data.turn?.number ?? null,
    additions: pkg.additions, deletions: pkg.deletions, files,
  };
  return new TextEncoder().encode(JSON.stringify(snapshot)).length <= 1024 * 1024 ? snapshot : null;
}

export function withReview(entries: SavedReview[], next: SavedReview): SavedReview[] {
  if (entries.some(r => r.path === next.path && r.savedAt > next.savedAt)) return entries;
  return [next, ...entries.filter(r => r.path !== next.path)].sort((a, b) => b.savedAt - a.savedAt).slice(0, 5);
}
