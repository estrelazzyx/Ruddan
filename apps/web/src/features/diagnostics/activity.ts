import type { Locale } from '../../lib/i18n/index.ts';
import type { ActivityEntry, ActivityPage, ActivityQuery } from '../../lib/transport.ts';

export interface ActivityFilters {
  kind: ActivityEntry['kind'] | 'all';
  days: 1 | 7 | null;
  thread?: Pick<ActivityEntry, 'threadId' | 'threadTitle'>;
}

export const defaultFilters: ActivityFilters = { kind: 'all', days: 7 };

export function activityQuery(filters: ActivityFilters, now: number): ActivityQuery {
  return {
    limit: 25,
    ...(filters.days === null ? {} : { since: Math.max(0, now - filters.days * 86_400_000) }),
    ...(filters.kind === 'all' ? {} : { kind: filters.kind }),
    ...(filters.thread ? { threadId: filters.thread.threadId } : {}),
  };
}

export function activityKey(entry: ActivityEntry) {
  return JSON.stringify([entry.threadId, entry.seq]);
}

// 翻页使用首屏的时间范围和服务端游标。时间相同的不同线程、不同序号各自保留。
export function appendActivity(previous: ActivityEntry[], page: ActivityPage, query: ActivityQuery): ActivityPage {
  const items = new Map<string, ActivityEntry>();
  if (query.before) for (const row of previous) items.set(activityKey(row), row);
  for (const row of page.items) items.set(activityKey(row), row);
  const { before } = query;
  const { next } = page;
  const repeated = before && next && before.at === next.at && before.threadId === next.threadId && before.seq === next.seq;
  return { items: [...items.values()], next: repeated ? null : next };
}

export function activityDuration(entry: Pick<ActivityEntry, 'durationMs' | 'durationSource'>, locale: Locale): string {
  const { durationMs: ms, durationSource } = entry;
  const en = locale === 'en';
  if (ms === null || !Number.isFinite(ms) || ms < 0) return en ? 'Duration unknown' : '耗时未知';
  const seconds = (ms % 60000) / 1000;
  const minutes = Math.floor(ms / 60000);
  const amount = ms < 1000 ? ms + (en ? ' ms' : ' 毫秒')
    : (minutes ? minutes + (en ? ' min ' : ' 分 ') : '') + seconds + (en ? ' s' : ' 秒');
  if (durationSource === 'observed') return (en ? 'Observed ' : '观测耗时 ') + amount;
  return (en ? 'Duration ' : '耗时 ') + amount;
}
