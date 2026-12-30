import type { HistoryProvider, UsagePrice, UsageRow, UsageSettings, UsageSummary } from '../../lib/transport.ts';

export const providers = { codex: 'Codex', claude: 'Claude Code' } as const;
export const agents: HistoryProvider[] = ['codex', 'claude'];
export type Source = 'marina' | 'history';

export function selectedSource(requested: Source, settings: UsageSettings | null): Source {
  return requested === 'history' && settings && agents.some(key => settings.history[key] === true) ? 'history' : 'marina';
}

// 旧主机或演示数据没有来源。它们只可用于默认看板。
export function matchesSource(data: UsageSummary, source: Source) {
  return source === 'history' ? data.source === 'history'
    : (data.source === 'marina' || data.source === undefined) && !data.scans;
}

export function usageTotals(rows: readonly UsageRow[]) {
  let input = 0;
  let output = 0;
  let cost = 0;
  let unpriced = 0;
  for (const row of rows) {
    // 缓存读写已计入输入量。
    input += row.inputTokens;
    output += row.outputTokens;
    if (row.estCostUsd === null || !Number.isFinite(row.estCostUsd)) unpriced++;
    else cost += row.estCostUsd;
  }
  return { input, output, cost: rows.length > unpriced ? cost : null, unpriced };
}

export function dollars(cost: number | null, locale: string): string {
  if (cost === null || !Number.isFinite(cost)) return locale === 'en' ? 'Unpriced' : '未定价';
  if (cost > 0 && cost < 0.01) return '< $0.01';
  return '$' + new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cost);
}

// 只翻译服务端追加的窗口说明。实例名由用户指定，原样保留。
export function limitLabel(label: string, locale: string) {
  if (locale !== 'en') return label;
  return label.replace(/ · 主窗口$/, ' · Primary window').replace(/ · 次窗口$/, ' · Secondary window')
    .replace(/ · 每周$/, ' · Weekly').replace(/ · (\d+) 小时窗口$/, ' · $1h window');
}

// 不能给缺失型号的所有用量套用同一个自定义单价。
export function validProvider(value: string) {
  return value !== 'unknown' && !value.startsWith('sk-') && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);
}
export function validModel(value: string) {
  return value !== 'unknown' && /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,127}$/.test(value) && !/(?:^sk-|:\/\/|\.\.\/)/i.test(value);
}

export type PriceFields = Record<keyof UsagePrice, string>;
export function priceFields(provider = '', model = '', price?: UsagePrice): PriceFields {
  return { provider, model, input: String(price?.input ?? ''), output: String(price?.output ?? ''),
    cached: String(price?.cached ?? ''), cacheWrite: String(price?.cacheWrite ?? '') };
}

function rate(raw: string) {
  const text = raw.trim();
  if (!/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value > 1_000_000) return null;
  if (value === 0 && /[1-9]/.test(text.split(/e/i)[0]!)) return null;
  return value;
}
export function parsePrice(fields: PriceFields): UsagePrice | null {
  const provider = fields.provider.trim();
  const model = fields.model.trim();
  if (!validProvider(provider) || !validModel(model)) return null;
  const input = rate(fields.input);
  const output = rate(fields.output);
  if (input === null || output === null) return null;
  const price: UsagePrice = { provider, model, input, output };
  for (const key of ['cached', 'cacheWrite'] as const) {
    if (!fields[key].trim()) continue;
    const value = rate(fields[key]);
    if (value === null) return null;
    price[key] = value;
  }
  return price;
}
