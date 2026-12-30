import type { UsageRow } from '../../lib/transport.ts';
import { usageTotals, validModel, validProvider } from './usage.ts';

export type Alias = { provider: string; instance: string; preview: string; release: string };
export const emptyAlias: Alias = { provider: '', instance: '', preview: '', release: '' };

export function parseAlias(value: unknown): Alias | null {
  if (!value || typeof value !== 'object') return null;
  const { provider, instance, preview, release } = value as Partial<Alias>;
  if (typeof provider !== 'string' || typeof instance !== 'string' || typeof preview !== 'string' || typeof release !== 'string') return null;
  const rule = { provider: provider.trim(), instance: instance.trim(), preview: preview.trim(), release: release.trim() };
  return validProvider(rule.provider) && (!rule.instance || validModel(rule.instance)) &&
    validModel(rule.preview) && validModel(rule.release) && rule.preview !== rule.release ? rule : null;
}

// 多个预览名可以合进一个正式名。拒绝重复、链式与循环映射，避免依赖添加顺序。
export function conflicts(rules: readonly Alias[], rule: Alias) {
  return rules.some(r => r.provider === rule.provider && r.instance === rule.instance &&
    (r.preview === rule.preview || r.preview === rule.release || r.release === rule.preview));
}

export function readAliases(raw: string | null): Alias[] {
  if (!raw) return [];
  let values: unknown;
  try { values = JSON.parse(raw); } catch { return []; }
  const rules: Alias[] = [];
  if (Array.isArray(values)) for (const value of values.slice(0, 256)) {
    const rule = parseAlias(value);
    if (rule && !conflicts(rules, rule)) rules.push(rule);
  }
  return rules;
}

export const providerLabel = (rule: Alias) => rule.instance ? rule.provider + ' · ' + rule.instance : rule.provider;

function key(provider: string | undefined, label: string, model: string) {
  return JSON.stringify([provider, label, model]);
}

// 价格和上下文都属于原始模型。分组只改变展示，不给未定价的预览版套用正式版价格。
export function groupUsage(rows: readonly UsageRow[], rules: readonly Alias[]) {
  const targets = new Map<string, string>();
  for (const rule of rules) {
    const label = providerLabel(rule);
    targets.set(key(rule.provider, label, rule.preview), rule.release);
    targets.set(key(rule.provider, label, rule.release), rule.release);
  }
  const groups = new Map<string, { model: string; label: string; members: UsageRow[] }>();
  for (const row of rows) {
    const target = targets.get(key(row.provider, row.label, row.model));
    const model = target ?? row.model;
    const id = target ? key(row.provider, row.label, model) : String(groups.size);
    const group = groups.get(id) ?? { model, label: row.label, members: [] };
    group.members.push(row);
    groups.set(id, group);
  }
  return [...groups.values()].map(group => {
    const { members } = group;
    const totals = usageTotals(members);
    const original = members.length === 1 && members[0]!.model === group.model ? members[0] : undefined;
    return { ...group, original, ...totals,
      cachedTokens: members.reduce((n, row) => n + (row.cachedTokens ?? 0), 0),
      cacheWrite1hTokens: members.reduce((n, row) => n + (row.cacheWrite1hTokens ?? 0), 0),
      cacheWriteTokens: members.reduce((n, row) => n + (row.cacheWriteTokens ?? 0), 0) };
  });
}
