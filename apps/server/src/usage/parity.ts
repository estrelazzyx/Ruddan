import type { HistoryProvider, UsageDrift } from '@marina/contracts';
import { UUID } from './history-events.ts';
import type { HistoryUsage } from './history.ts';
import { modelName } from './pricing.ts';

const MAX_SKEW = 120_000;
const MAX_ALERTS = 10;
const EMBEDDED_UUID = /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i;
type Pair = { marina: HistoryUsage[]; history: HistoryUsage[] };

function valid(row: HistoryUsage) {
  const { inputTokens, outputTokens, cachedTokens = 0, cacheWriteTokens = 0, cacheWrite1hTokens = 0 } = row;
  return Number.isSafeInteger(row.at) && row.at >= 0 && row.at <= 8_640_000_000_000_000 &&
    [inputTokens, outputTokens, cachedTokens, cacheWriteTokens, cacheWrite1hTokens]
      .every(n => Number.isSafeInteger(n) && n >= 0 && n <= 10_000_000_000) &&
    cachedTokens + cacheWriteTokens <= inputTokens && cacheWrite1hTokens <= cacheWriteTokens;
}

// 缺失、无效或时间差过大的任何一条都会使这一组失去可比性，不能只挑能对上的记录。
function aligned({ marina, history }: Pair) {
  if (!marina.length || marina.length !== history.length || !marina.every(valid) || !history.every(valid)) return false;
  const byTime = (a: HistoryUsage, b: HistoryUsage) => a.at - b.at;
  marina.sort(byTime);
  history.sort(byTime);
  return marina.every((row, index) => Math.abs(row.at - history[index]!.at) <= MAX_SKEW);
}

// 按相对偏差降序。命令行报告零、Ruddan 报告正数时优先提示，比例相同再比较多出的数量。
function severity(a: UsageDrift, b: UsageDrift) {
  const ratioA = a.marinaTokens / a.historyTokens;
  const ratioB = b.marinaTokens / b.historyTokens;
  if (ratioA !== ratioB) return ratioB - ratioA;
  return (b.marinaTokens - b.historyTokens) - (a.marinaTokens - a.historyTokens) ||
    a.model.localeCompare(b.model) || a.metric.localeCompare(b.metric);
}

/** FR-USE-09 只比较同一会话和模型的两种计量。临时分组标识不进入告警。 */
export function compareUsage(provider: HistoryProvider, marina: HistoryUsage[], history: HistoryUsage[]): UsageDrift[] {
  const groups = new Map<string, Pair>();
  function group(source: keyof Pair, rows: HistoryUsage[]) {
    for (const row of rows) {
      const { sessionId, model } = row;
      if (typeof sessionId !== 'string' || !UUID.test(sessionId)) continue;
      if (modelName(model).toLowerCase() === 'unknown' || /[/:]/.test(model) || EMBEDDED_UUID.test(model)) continue;
      const key = sessionId.toLowerCase() + ':' + model;
      let pair = groups.get(key);
      if (!pair) {
        pair = { marina: [], history: [] };
        groups.set(key, pair);
      }
      pair[source].push(row);
    }
  }
  group('marina', marina);
  group('history', history);

  const worst = new Map<string, UsageDrift>();
  for (const pair of groups.values()) {
    if (!aligned(pair)) continue;
    const model = pair.marina[0]!.model;
    for (const [metric, field] of [['input', 'inputTokens'], ['output', 'outputTokens']] as const) {
      const marinaTokens = pair.marina.reduce((sum, row) => sum + row[field], 0);
      const historyTokens = pair.history.reduce((sum, row) => sum + row[field], 0);
      if (!Number.isSafeInteger(marinaTokens) || !Number.isSafeInteger(historyTokens)) continue;
      // 令牌数为整数，避免将恰好 5% 的边界因浮点舍入误判为超额。
      if (marinaTokens - historyTokens <= Math.floor(historyTokens / 20)) continue;
      const key = metric + ':' + model;
      const drift = { provider, model, metric, marinaTokens, historyTokens };
      const previous = worst.get(key);
      if (!previous || severity(drift, previous) < 0) worst.set(key, drift);
    }
  }
  return [...worst.values()].sort(severity).slice(0, MAX_ALERTS);
}
