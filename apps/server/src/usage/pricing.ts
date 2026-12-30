import type { UsagePrice, UsageRates, UsageRow } from '@marina/contracts';

// 标准 API 美元价 / 百万 token。来源与假设见 README 的「用量与额度」。
// 只匹配已知模型，不根据名称中的相似片段推测价格。
interface Rate extends UsageRates { longContext?: boolean; hourly?: number }
const catalogs = {
  codex: { version: /-20\d\d-\d\d-\d\d$/, hourlyFactor: undefined },
  claude: { version: /-20\d{6}$/, hourlyFactor: 2 },
};
type Catalog = keyof typeof catalogs;
const standard = new Map<string, Rate>();
function builtin(provider: Catalog, names: string[], input: number, output: number, cached: number, cacheWrite?: number, longContext = false) {
  const factor = catalogs[provider].hourlyFactor;
  const rate = { input, output, cached, cacheWrite, longContext, hourly: factor ? input * factor : undefined };
  for (const name of names) standard.set(provider + ':' + name, rate);
}

builtin('codex', ['gpt-6.3-astra', 'gpt-6.2-astra'], 8, 40, 0.4, 10, true);
builtin('codex', ['gpt-6.2-sol', 'gpt-6.1-sol'], 2, 10, 0.1, 2.5, true);
builtin('codex', ['gpt-6.1-terra'], 1, 5, 0.05, 1.25, true);
builtin('codex', ['gpt-6-luna'], 0.1, 0.5, 0.01, 0.125, true);
builtin('codex', ['gpt-5.5'], 5, 30, 0.5, undefined, true);
builtin('codex', ['gpt-5.4'], 2.5, 15, 0.25, undefined, true);
builtin('codex', ['gpt-5.4-mini'], 0.75, 4.5, 0.075);
builtin('codex', ['gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5.2'], 1.75, 14, 0.175);
builtin('codex', ['gpt-5.1-codex', 'gpt-5.1', 'gpt-5-codex', 'gpt-5'], 1.25, 10, 0.125);
builtin('codex', ['gpt-5-mini'], 0.25, 2, 0.025);
builtin('claude', ['claude-fable-5-2', 'claude-mythos-5-2'], 8, 40, 0.2, 10);
builtin('claude', ['claude-opus-5-6', 'claude-opus-5-5'], 4, 20, 0.2, 5);
builtin('claude', ['claude-sonnet-5-6', 'claude-sonnet-5-5'], 2, 10, 0.1, 2.5);
builtin('claude', ['claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5'], 5, 25, 0.5, 6.25);
builtin('claude', ['claude-opus-4-1', 'claude-opus-4'], 15, 75, 1.5, 18.75);
builtin('claude', ['claude-sonnet-5'], 2, 10, 0.2, 2.5);
builtin('claude', ['claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-sonnet-4'], 3, 15, 0.3, 3.75);
builtin('claude', ['claude-haiku-4-5'], 1, 5, 0.1, 1.25);

export const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MODEL = /^[a-z0-9][a-z0-9._:/+-]{0,127}$/i;
export function modelName(value: unknown): string {
  return typeof value === 'string' && MODEL.test(value) && !/(?:^sk-|:\/\/|\.\.\/)/i.test(value) ? value : 'unknown';
}

type Sample = Pick<UsageRow, 'inputTokens' | 'outputTokens' | 'cachedTokens' | 'cacheWriteTokens' | 'cacheWrite1hTokens' | 'contextUsedPct'>;
function tokens(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 10_000_000_000;
}

export class UsageTotals {
  private readonly overrides: Map<string, UsagePrice>;
  private readonly rows = new Map<string, UsageRow>();
  truncated = false;

  constructor(prices: UsagePrice[]) {
    this.overrides = new Map(prices.map(price => [price.provider + ':' + price.model, price]));
  }

  // 按单次上报定价。先相加再定价会把多次短请求误判为长上下文。
  add(provider: string, label: string, model: string, sample: Sample) {
    const { inputTokens: input, outputTokens: output, cachedTokens: read = 0, cacheWriteTokens: write = 0, cacheWrite1hTokens: hour = 0 } = sample;
    if (![input, output, read, write, hour].every(tokens) || read + write > input || hour > write) {
      this.truncated = true;
      return;
    }
    if (!input && !output) return;
    const key = provider + '\0' + label + '\0' + model;
    const custom = this.overrides.get(provider + ':' + model);
    const base = Object.hasOwn(catalogs, provider) ? model.replace(catalogs[provider as Catalog].version, '') : model;
    const rates: Rate | undefined = custom ?? standard.get(provider + ':' + base);
    let row = this.rows.get(key);
    if (!row) {
      if (this.rows.size >= 512) {
        this.truncated = true;
        return;
      }
      row = { provider, label, model, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0,
        priceSource: custom ? 'custom' : rates ? 'builtin' : 'unknown', estCostUsd: rates ? 0 : null };
      this.rows.set(key, row);
    }
    row.inputTokens += input;
    row.outputTokens += output;
    row.cachedTokens = (row.cachedTokens ?? 0) + read;
    row.cacheWriteTokens = (row.cacheWriteTokens ?? 0) + write;
    if (hour) row.cacheWrite1hTokens = (row.cacheWrite1hTokens ?? 0) + hour;
    // 事件按时间倒序，保留最近一次明确上报的上下文占比。
    if (row.contextUsedPct == null && typeof sample.contextUsedPct === 'number' && Number.isFinite(sample.contextUsedPct)) {
      row.contextUsedPct = Math.min(100, Math.max(0, sample.contextUsedPct));
    }
    if (rates && row.estCostUsd !== null) {
      const long = rates.longContext && input > 272_000;
      const regularWrite = rates.cacheWrite ?? rates.input;
      const hourWrite = rates.hourly ?? regularWrite;
      const cost = (input - read - write) * rates.input + read * (rates.cached ?? rates.input)
        + (write - hour) * regularWrite + hour * hourWrite;
      row.estCostUsd += (cost * (long ? 2 : 1) + output * rates.output * (long ? 1.5 : 1)) / 1_000_000;
    }
  }

  result(): UsageRow[] {
    return [...this.rows.values()].sort((a, b) => b.inputTokens + b.outputTokens - a.inputTokens - a.outputTokens);
  }
}
