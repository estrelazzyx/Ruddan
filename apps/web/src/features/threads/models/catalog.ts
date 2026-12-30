import { claudeEffortLevels, claudeModelIDs, codexEffortLevels, codexModelIDs } from '@marina/contracts';
import type { ModelChoice, ModelSource } from './choice.ts';
import { driverName, isClaudeAlias, modelName, sameSource } from './choice.ts';

// 来自 CLI 的内置离线候选，仅用于补全。账户和本机安装版本决定实际可用的模型。
// 未知 ID 不猜测推理上限。手工填写的模型只在明确收藏时记在这台设备上。
export interface ModelRow extends ModelChoice {
  name: string;
  source: ModelSource;
  levels: readonly string[];
  key: string;
  group?: 'version' | 'alias' | 'saved';
  custom?: boolean;
}

export function allowedID(id: string) {
  return id.length > 0 && id.length <= 200 && id.trim() === id && !/^-|[\x00-\x1f\x7f]/.test(id);
}

export function sourceKey(source: Pick<ModelChoice, 'driverId' | 'instanceId'>): string {
  return JSON.stringify([source.driverId, source.instanceId]);
}

export function rowKey(row: ModelChoice) {
  return JSON.stringify([row.driverId, row.instanceId, row.model]);
}

export function readStars(key: string): ModelChoice[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(data)) return data.filter(x => x && typeof x.driverId === 'string' &&
      (x.instanceId === null || typeof x.instanceId === 'string') && typeof x.model === 'string' && allowedID(x.model))
      .slice(0, 100).map(({ driverId, instanceId, model }) => ({ driverId, instanceId, model }));
  } catch { /* 隐私模式，当前菜单仍然可用。 */ }
  return [];
}

export function levelsFor(driverId: string, model: string | null): readonly string[] {
  if (driverId === 'claude') return claudeEffortLevels(model);
  if (driverId === 'codex') return codexEffortLevels(model);
  return [];
}

export function listModels(source: ModelSource, selected: ModelChoice, stars: ModelChoice[], en: boolean, query: string): ModelRow[] {
  const { driverId, instanceId, capabilities: caps } = source;
  const known = driverId === 'codex' ? codexModelIDs : driverId === 'claude' ? claudeModelIDs : [];
  const levelsOf = (model: string | null) => caps.supportsTurnEffort ? levelsFor(driverId, model) : [];
  const local = sameSource(source, selected);
  const queryText = query.trim();
  const normalize = (s: string) => s.toLowerCase().replace(/[\s._-]+/g, '');
  const filter = normalize(queryText);
  const ids = new Set<string | null>([null]);
  if (caps.supportsModelSelection || caps.supportsTurnModel) {
    for (const model of known) ids.add(model);
    if (local && selected.model) ids.add(selected.model);
    for (const item of stars) if (sameSource(source, item)) ids.add(item.model);
  }
  const rows: ModelRow[] = [];
  for (const model of ids) {
    const name = model ? modelName(model) : driverName(driverId, en) + (en ? ' default' : ' 默认');
    const key = rowKey({ driverId, instanceId, model });
    if (filter && !normalize([name, model, source.label, driverName(driverId, en)].join(' ')).includes(filter)) continue;
    const levels = levelsOf(model);
    const effort = local && selected.model === model && caps.supportsTurnEffort ? selected.effort : undefined;
    const group = driverId !== 'claude' || !model ? undefined : isClaudeAlias(model) ? 'alias'
      : known.includes(model) ? 'version' : 'saved';
    rows.push({ name, source, driverId, instanceId, model, key, levels, effort, group });
  }
  // 完整输入别名时，Enter 仍选别名。过滤已有模型时，不把关键词混进列表。
  if (queryText) {
    const exact = rows.findIndex(row => row.model?.toLowerCase() === queryText.toLowerCase());
    if (exact > 0) rows.unshift(rows.splice(exact, 1)[0]!);
  }
  if (rows.length === 0 && (caps.supportsModelSelection || caps.supportsTurnModel) && allowedID(queryText)) {
    const next = { driverId, instanceId, model: queryText };
    rows.push({ name: queryText, source, ...next, key: rowKey(next), levels: levelsOf(queryText), custom: true });
  }
  return rows;
}
