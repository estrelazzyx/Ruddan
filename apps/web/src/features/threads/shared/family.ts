import type { ThreadSummary } from '@marina/contracts';
import type { Preferences } from '../../../lib/preferences.ts';

export type ChildOpen = Preferences['childOpen'];
export type FamilyItem = Pick<ThreadSummary, 'environmentId' | 'id' | 'delegatedFrom' | 'sideOf'>;
export type FamilyDirectory = { visible: ReadonlyMap<string, ThreadSummary>; side: boolean };

export function chatLink(item: FamilyItem, childOpen: ChildOpen = 'split', directory?: FamilyDirectory) {
  const solo = '/threads/' + encodeURIComponent(item.id);
  const id = item.delegatedFrom || item.sideOf;
  if (!id || id === item.id) return solo;
  const parent = directory?.visible.get(id);
  if (directory && (!parent || parent.environmentId !== item.environmentId || parent.isArchived)) return solo;
  const main = '/threads/' + encodeURIComponent(id);
  if (item.delegatedFrom) return childOpen === 'split' ? main + '?child=' + encodeURIComponent(item.id) : solo;
  return directory?.side && parent && !parent.sideOf && !parent.delegatedFrom && parent.provider?.capabilities?.output === 'structured'
    ? main + '?side=' + encodeURIComponent(item.id) : solo;
}

const key = (item: FamilyItem, id = item.id) => item.environmentId + '/' + id;

/** 排序和筛选由上层决定。每组取第一位成员的位置，保留组内顺序和过滤后落单的子项。 */
export function chatTree<T extends FamilyItem>(items: readonly T[]) {
  if (!items.some(t => t.delegatedFrom)) return items.map(item => ({ item, depth: 0 }));
  const rows = new Map(items.map(item => [key(item), item]));
  const children = new Map<string,T[]>();
  for (const item of items) {
    if (!item.delegatedFrom) continue;
    const parent = key(item, item.delegatedFrom);
    const siblings = children.get(parent) ?? [];
    siblings.push(item);
    children.set(parent, siblings);
  }
  const result: { item: T; depth: number }[] = [];
  const seen = new Set<T>();
  const insert = (item: T, depth: number) => {
    if (seen.has(item)) return;
    result.push({ item, depth });
    seen.add(item);
    for (const child of children.get(key(item)) ?? []) insert(child, depth + 1);
  };
  for (const item of items) {
    if (seen.has(item)) continue;
    let root = item;
    const ancestors = new Set<T>();
    while (root.delegatedFrom && !ancestors.has(root)) {
      ancestors.add(root);
      const parent = rows.get(key(root, root.delegatedFrom));
      if (!parent) break;
      root = parent;
    }
    insert(root, 0);
  }
  return result;
}
