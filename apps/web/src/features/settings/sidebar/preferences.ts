import type { Transport } from '../../../lib/transport.ts';
import type { ThreadSummary } from '@marina/contracts';
import { chatOrder } from '../../threads/shared/activity.ts';

export type RailView = 'projects' | 'recent' | 'active';
export type ProjectOrder = 'recent' | 'name' | 'manual';
export type Sidebar = {
  view: RailView; order: ProjectOrder; limit: number; summary: boolean; branch: boolean;
  pinned: string[]; manual: string[]; closed: string[];
};
export const defaults: Sidebar = {
  view: 'projects', order: 'recent', limit: 30, summary: true, branch: false, pinned: [], manual: [], closed: [],
};

export function sidebarScope(client: Pick<Transport, 'kind' | 'session' | 'supports'> & { readonly environmentId?: unknown }) {
  const session = client.session;
  if (session?.kind === 'guest' || session?.guestThreadId || session?.revokedAt != null ||
      !client.supports('thread.list') || (session && !session.scopes.includes('thread:read'))) return '';
  if (client.kind === 'demo') return 'demo';
  return typeof client.environmentId === 'string' ? client.environmentId : '';
}

function keys(input: unknown): string[] {
  return Array.isArray(input) ? [...new Set(input.filter(id => typeof id === 'string' && /^[a-z0-9]{2,14}$/.test(id)))] : [];
}

export function readSidebar(raw: string | null, legacy?: string | null): Sidebar {
  let x: Partial<Sidebar> = {};
  if (raw) {
    try { x = JSON.parse(raw) ?? {}; } catch { return defaults; }
  } else if (legacy === 'recent' || legacy === 'active') return { ...defaults, view: legacy };
  return {
    view: x.view === 'active' || x.view === 'recent' ? x.view : 'projects',
    order: x.order === 'manual' || x.order === 'name' ? x.order : 'recent',
    limit: x.limit === 3 || x.limit === 5 || x.limit === 10 ? x.limit : defaults.limit,
    summary: x.summary !== false, branch: x.branch === true,
    pinned: keys(x.pinned), manual: keys(x.manual), closed: keys(x.closed),
  };
}

// 只用于本机排序和展开状态。存储偏好时不写入项目路径，对话打开和新建仍用原始 ID。
function projectKey(id: string) {
  let x = 0, y = 1;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    x = Math.imul(x ^ c, 16777619);
    y = Math.imul(y + c, 31);
  }
  return (x >>> 0).toString(36).padStart(7, '0') + (y >>> 0).toString(36);
}

export function projectGroups(rows: readonly ThreadSummary[], prefs: Sidebar) {
  const groups = new Map<string, ThreadSummary[]>();
  for (const item of rows) {
    if (item.isArchived) continue;
    const id = item.projectId ?? '';
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  const positions = new Map(prefs.manual.map((key, i) => [key, i]));
  const pins = new Set(prefs.pinned);
  return Array.from(groups, ([id, items]) => {
    const key = projectKey(id);
    const title = items[0]!.projectTitle ?? '';
    const time = items.reduce((at, item) => Math.max(at, item.updatedAt), 0);
    return { id, key, title, time, items: items.sort(chatOrder), pinned: pins.has(key),
      position: positions.get(key) ?? Infinity };
  }).sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
    (prefs.order === 'manual' ? a.position - b.position : prefs.order === 'name'
      ? Number(!a.title) - Number(!b.title) || a.title.localeCompare(b.title, undefined, { numeric: true }) : 0) ||
    b.time - a.time || a.id.localeCompare(b.id));
}
export type ProjectGroup = ReturnType<typeof projectGroups>[number];

export function toggle(ids: string[], key: string) {
  return ids.includes(key) ? ids.filter(id => id !== key) : [...ids, key];
}
