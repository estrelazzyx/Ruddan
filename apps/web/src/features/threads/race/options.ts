import type { RaceCandidate, RaceComparison, RaceSummary } from '@marina/contracts';
import { driverName, effortName, modelName, sameSource, type ModelChoice, type ModelSource } from '../models/choice.ts';
import { taskChoice } from '../delegation/tasks.ts';

export function candidateName(item: RaceCandidate, en: boolean) {
  const provider = driverName(item.driverId, en);
  const name = item.model && modelName(item.model);
  const title = name?.startsWith('Claude') && item.driverId === 'claude' ? name :
    [provider, name || (en ? 'Default' : '默认模型')].join(' · ');
  return item.effort ? title + ' · ' + effortName(item.effort, en, item.driverId) : title;
}

export function nextOption(sources: ModelSource[], existing: ModelChoice[], parent: ModelChoice): ModelChoice | null {
  const source = (!existing.length && sources.find(s => sameSource(s, parent))) ||
    sources.find(s => !existing.some(entry => s.driverId === entry.driverId)) ||
    sources.find(s => !existing.some(entry => sameSource(s, entry) && !entry.model)) || sources[0];
  if (!source) return null;
  return { driverId: source.driverId, instanceId: source.instanceId,
    model: !existing.length && sameSource(source, parent) && source.capabilities.supportsModelSelection
      ? parent.model : null };
}

export function defaults(sources: ModelSource[], parent: ModelChoice) {
  const rows: ModelChoice[] = [];
  while (rows.length < 2) {
    const value = nextOption(sources, rows, parent);
    if (!value) break;
    rows.push(value);
  }
  return rows;
}

export function candidates(sources: ModelSource[], parent: ModelChoice, choices: ModelChoice[]) {
  const seen = new Set<string>();
  const items: RaceCandidate[] = [];
  const rows = choices.map(choice => {
    const result = taskChoice(sources, parent, choice);
    const { current, missing, changed, model, effort } = result;
    const identity = JSON.stringify([choice.driverId, choice.model?.trim() || '']);
    const duplicate = seen.has(identity);
    seen.add(identity);
    if (current && !missing && !changed && !duplicate) {
      items.push({
        driverId: current.driverId, ...(model && { model }), ...(effort && { effort }),
        ...(current.instanceId && { providerInstanceId: current.instanceId }),
      });
    }
    return { ...result, duplicate };
  });
  return { rows, items, valid: items.length === choices.length && items.length >= 2 && items.length <= 4 };
}

// 选择只对应眼前的一份结果。同一智能体重试、提交变化或未提交内容变化后必须重新选。
export type Selection = { taskId: string; version: string };
export function selectedLane(lanes: RaceComparison[], selected: Selection | null) {
  return selected && lanes.find(lane => lane.taskId === selected.taskId && lane.eligible &&
    !lane.blocked && lane.version && lane.version === selected.version) || null;
}

export function resultKey(race: RaceSummary): string {
  return JSON.stringify([race.raceId, race.state,
    race.lanes.map(lane => [lane.taskId, lane.attemptId, lane.state, lane.waitingForCheckpoint])]);
}

// 相同文件优先对照，其次列出只有某个方案涉及的文件。保留每份补丁的原始顺序。
export function reviewPaths(sets: RaceComparison[]) {
  const groups = sets.map(item => new Set(item.diff.map(file => file.path)));
  const paths = [...new Set(groups.flatMap(group => [...group]))];
  return groups.length === 2 ? paths.sort((a, b) =>
    Number(groups.every(g => g.has(b))) - Number(groups.every(g => g.has(a)))) : paths;
}

export function matchingFile(lane: RaceComparison, path: string) {
  return lane.diff.find(file => file.path === path) ?? lane.diff.find(file => file.oldPath === path);
}
