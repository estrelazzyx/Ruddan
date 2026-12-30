import type { InboxEntry, InboxKind, InboxListing, Transport } from '../../lib/transport.ts';

/** 顺序与服务端 InboxBoard 一致，跨环境使用等待时长以免两台主机的时钟误差影响排序。 */
export const risk: readonly InboxKind[] = ['approval', 'failed', 'question', 'waiting', 'review'];

/** 卡片优先展示项目目录名。完整路径继续用于筛选、提示和无障碍名称。 */
export function projectName(root: string): string {
  if (/^[A-Za-z]:[\\/]*$/.test(root)) return root;
  const separator = /^[A-Za-z]:\\|^\\\\/.test(root) ? /[\\/]+/ : /\/+/;
  return root.split(separator).filter(Boolean).at(-1) ?? root;
}

export interface Source {
  id: string;
  name: string;
  client: Transport;
  linked: boolean;
  online: boolean;
  reload: () => void;
  data: InboxListing | null;
  received: number;
}

export interface InboxRow {
  key: string;
  item: InboxEntry;
  source: Source;
  hostOffsetMs: number;
  localSnoozedUntil: number | null;
}

export function aggregate(sources: readonly Source[], handled: ReadonlySet<string>): InboxRow[] {
  const rows = new Map<string, InboxRow>();
  for (const source of sources) {
    // 每份列表有自己的主机时间。旧版没有时间戳时仍按原来的绝对时刻处理。
    const at = source.data?.asOf;
    const hostOffsetMs = typeof at === 'number' && Number.isSafeInteger(at) ? at - source.received : 0;
    for (const item of source.data?.items ?? []) {
      if (source.id && item.environmentId !== source.id) continue;
      const key = JSON.stringify([item.environmentId, source.client.session?.id ?? null, item.id]);
      if (handled.has(key) || rows.has(key)) continue;
      const localSnoozedUntil = item.snoozedUntil === null ? null : item.snoozedUntil - hostOffsetMs;
      rows.set(key, { key, item, source, hostOffsetMs, localSnoozedUntil });
    }
  }
  return [...rows.values()].sort((a, b) =>
    risk.indexOf(a.item.kind) - risk.indexOf(b.item.kind) ||
    (a.source.received - a.item.waitedMs) - (b.source.received - b.item.waitedMs) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** 项目筛选中，空字符串代表全部，null 代表没有项目的临时线程。 */
export function filterInbox(rows: readonly InboxRow[], now: number, environment: string, project: string | null,
  kind: InboxKind | 'all', showSnoozed: boolean, targetKey?: string) {
  const counts: Record<InboxKind, number> = { approval: 0, question: 0, waiting: 0, review: 0, failed: 0 };
  const items: InboxRow[] = [];
  let total = 0;
  let snoozed = 0;
  let hidden = 0;
  for (const row of rows) {
    const { item } = row;
    if (environment && item.environmentId !== environment) continue;
    if (project !== '' && item.projectRoot !== project) continue;
    const matches = kind === 'all' || item.kind === kind;
    if ((row.localSnoozedUntil ?? 0) > now) {
      snoozed++;
      if (!showSnoozed) {
        // 通知只临时显示对应的那张卡，不能让它或其他暂缓项计入当前待办。
        if (matches && row.key === targetKey) items.push(row);
        else hidden++;
        continue;
      }
    }
    counts[item.kind]++;
    total++;
    if (matches) items.push(row);
  }
  return { items, counts, total, snoozed, hidden };
}
