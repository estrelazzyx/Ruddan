import { homedir } from 'node:os';
import { RpcError, type HistoryProvider, type RpcParams, type RpcResult, type UsagePrice, type UsageRates,
  type UsageDrift, type UsageScan, type UsageSettings, type UsageSummary, type UsageWindow } from '@marina/contracts';
import type { Db } from '../db.ts';
import { invalid, optionalInt, recordOf, textOf } from '../params.ts';
import type { AppContext, Connection } from '../rpc.ts';
import type { readUsageHistory } from './history.ts';
import { createRequire } from 'node:module';
import { agents, historyProvider } from './agents.ts';
import { liveSummary, matchingSamples, usageIdentity, usageIndexes, usageRetention, usageSession } from './live.ts';
import { modelName, PROVIDER, UsageTotals } from './pricing.ts';

export interface UsageServices {
  home?: string;
  readHistory?: typeof readUsageHistory;
  now?: () => number;
}

const load = createRequire(import.meta.url);
const migrations = [`
  CREATE TABLE usage_consent (provider TEXT PRIMARY KEY, allowed INTEGER NOT NULL);
  CREATE TABLE usage_prices (provider TEXT NOT NULL, model TEXT NOT NULL, rates TEXT NOT NULL, PRIMARY KEY(provider,model));
  ${usageIndexes}
`, usageRetention, usageSession, usageIdentity];

function fields(value: unknown, keys: string[]) {
  const params = recordOf(value);
  if (Object.keys(params).some(key => !keys.includes(key))) invalid('不支持的用量参数');
  return params;
}

function parseRates(value: unknown): UsageRates {
  const rates = fields(value, ['input', 'output', 'cached', 'cacheWrite']);
  function read(key: string) {
    const n = rates[key];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1_000_000) invalid('请输入有效的每百万令牌美元单价');
    return n;
  }
  return { input: read('input'), output: read('output'),
    ...(rates.cached !== undefined ? { cached: read('cached') } : {}),
    ...(rates.cacheWrite !== undefined ? { cacheWrite: read('cacheWrite') } : {}) };
}

function local(conn: Connection) {
  if (conn.transport || conn.sessionId !== undefined || conn.restrictToThread !== undefined) {
    throw new RpcError('permission_denied', '只有本机可以管理用量设置和读取智能体历史');
  }
}

export class UsageService {
  private readonly db: Db;
  private readonly services: UsageServices;
  private readonly active = new Map<number, { controller: AbortController; result: Promise<UsageSummary> }>();
  private closed = false;
  private readonly timer: NodeJS.Timeout;
  private readonly pending = new Set<Promise<UsageSummary>>();

  constructor(db: Db, services: UsageServices = {}) {
    db.ensureSchema('usage', migrations);
    this.db = db;
    this.services = services;
    this.prune();
    this.timer = setInterval(() => {
      try { this.prune(); }
      catch { console.error('[marina] 用量索引清理失败，将在下一轮重试'); }
    }, 3_600_000).unref();
  }

  private retention(): number {
    return Number(this.db.raw.prepare('SELECT days FROM usage_policy WHERE id=1').get()!.days);
  }

  private prune() {
    const before = (this.services.now ?? Date.now)() - this.retention() * 86_400_000;
    this.db.raw.prepare('DELETE FROM usage_history WHERE at<?').run(before);
    this.db.raw.prepare('DELETE FROM usage_windows WHERE at<?').run(before);
  }

  recordLimits(threadId: string, value: { primary: UsageWindow | null; secondary: UsageWindow | null }) {
    if (this.closed) return;
    const project = (w: UsageWindow | null) => w && {
      usedPercent: w.usedPercent, resetsAt: w.resetsAt, windowDurationMins: w.windowDurationMins,
    };
    const snapshot = { type: 'usage.limits', primary: project(value.primary), secondary: project(value.secondary) };
    this.db.raw.prepare(`INSERT OR REPLACE INTO usage_windows(stream_id,driver_id,provider_instance_id,at,snapshot)
      SELECT id,driver_id,coalesce(provider_instance_id,''),?,? FROM threads WHERE id=?`)
      .run((this.services.now ?? Date.now)(), JSON.stringify(snapshot), threadId);
  }

  settings(): UsageSettings & { retentionDays: number } {
    const history: UsageSettings['history'] = { codex: null, claude: null };
    for (const { provider, allowed } of this.db.raw.prepare('SELECT provider,allowed FROM usage_consent').all()) {
      if (historyProvider(provider)) history[provider] = allowed === 1;
    }
    const prices: UsagePrice[] = this.db.raw.prepare('SELECT * FROM usage_prices ORDER BY provider,model').all()
      .map(r => ({ provider: r.provider, model: r.model, ...JSON.parse(String(r.rates)) }));
    return { history, prices, retentionDays: this.retention() };
  }

  configure(value: unknown): UsageSettings {
    const p = recordOf(value);
    if (this.closed) throw new RpcError('unavailable', '服务已停止');
    if (p.kind === 'retention') {
      fields(p, ['kind', 'days']);
      const days = optionalInt(p, 'days', 1, 365);
      if (days === undefined) invalid('请指定保留天数');
      this.db.transaction(() => {
        // 延长期限前先落实旧期限，避免定时清理间隔里已过期的索引重新出现。
        this.prune();
        this.db.raw.prepare('UPDATE usage_policy SET days=? WHERE id=1').run(days);
        this.prune();
      });
      this.cancel();
      return this.settings();
    }
    const provider = textOf(p, 'provider', 64);
    if (p.kind === 'history') {
      fields(p, ['kind', 'provider', 'allowed']);
      if (!historyProvider(provider) || typeof p.allowed !== 'boolean') invalid('请按智能体明确设置授权');
      this.db.raw.prepare('INSERT OR REPLACE INTO usage_consent VALUES(?,?)').run(provider, Number(p.allowed));
    } else if (p.kind === 'price') {
      fields(p, ['kind', 'provider', 'model', 'price']);
      const model = textOf(p, 'model');
      if (!PROVIDER.test(provider) || modelName(provider) === 'unknown' || modelName(model) === 'unknown') invalid('提供方或模型名称无效');
      if (p.price === null) {
        this.db.raw.prepare('DELETE FROM usage_prices WHERE provider=? AND model=?').run(provider, model);
      } else {
        const rates = parseRates(p.price);
        const { prices } = this.settings();
        if (prices.length >= 256 && !prices.some(r => r.provider === provider && r.model === model)) invalid('自定义单价已达上限');
        this.db.raw.prepare('INSERT OR REPLACE INTO usage_prices VALUES(?,?,?)').run(provider, model, JSON.stringify(rates));
      }
    } else invalid('未知的用量设置');
    // 已撤回时，正在读取的句柄和已生成但尚未返回的统计都要作废。
    this.cancel();
    return this.settings();
  }

  summary(days: number, source: 'marina' | 'history'): UsageSummary | Promise<UsageSummary> {
    if (this.closed) throw new RpcError('unavailable', '服务已停止');
    const until = (this.services.now ?? Date.now)();
    const { prices, history, retentionDays } = this.settings();
    days = Math.min(days, retentionDays);
    const since = until - days * 86_400_000;
    if (source === 'marina') return liveSummary(this.db, prices, since, until, retentionDays);
    const existing = this.active.get(days);
    if (existing) return existing.result;
    if (this.active.size >= 2) {
      const first = this.active.keys().next().value!;
      this.active.get(first)!.controller.abort();
      this.active.delete(first);
    }
    const controller = new AbortController();
    const result = this.history(agents.filter(agent => history[agent]), prices, since, until, controller.signal)
      .then(summary => {
        if (controller.signal.aborted) throw new RpcError('conflict', '历史读取已取消，请刷新');
        return { ...summary, retentionDays };
      })
      .finally(() => {
        this.pending.delete(result);
        if (this.active.get(days)?.controller === controller) this.active.delete(days);
      });
    this.pending.add(result);
    this.active.set(days, { controller, result });
    return result;
  }

  private async history(providers: HistoryProvider[], prices: UsagePrice[], since: number, until: number, signal: AbortSignal): Promise<UsageSummary> {
    const totals = new UsageTotals(prices);
    const scans: UsageScan[] = [];
    const drift: UsageDrift[] = [];
    for (const provider of providers) {
      let result;
      try {
        // 授权并选择本地历史后才加载文件解析器。检查授权和统计在线用量不读取历史。
        const read = this.services.readHistory ?? (load('./history.ts') as typeof import('./history.ts')).readUsageHistory;
        result = await read({
          home: this.services.home ?? homedir(), provider, since, until, signal,
        });
      } catch {
        if (signal.aborted) throw new RpcError('conflict', '历史读取已取消，请刷新');
        scans.push({ provider, files: 0, skipped: 1, missing: false, truncated: true });
        continue;
      }
      if (signal.aborted) throw new RpcError('conflict', '历史读取已取消，请刷新');
      const { files, skipped, missing, truncated } = result;
      scans.push({ provider, files, skipped, missing, truncated });
      if (!truncated && !skipped && !missing && result.records.length) {
        const samples = matchingSamples(this.db, provider, since, until);
        const { compareUsage } = load('./parity.ts') as typeof import('./parity.ts');
        drift.push(...compareUsage(provider, samples, result.records));
      }
      for (const record of result.records) {
        if (record.at >= since && record.at <= until) totals.add(provider, provider, modelName(record.model), record);
      }
    }
    return { source: 'history', byProvider: totals.result(), limits: [], scans, ...(drift.length ? { drift } : {}), truncated: totals.truncated || scans.some(s => s.truncated) };
  }

  private cancel() {
    for (const job of this.active.values()) job.controller.abort();
    this.active.clear();
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.cancel();
    await Promise.allSettled(this.pending);
  }
}

export type UsageMethod = 'usage.summary' | 'usage.settings' | 'usage.configure';
type Handlers = {
  [M in UsageMethod]: (ctx: AppContext, conn: Connection, params: RpcParams<M>) => RpcResult<M> | Promise<RpcResult<M>>;
};

export const usageHandlers: Handlers = {
  'usage.settings': (ctx, conn, p) => {
    local(conn);
    fields(p, []);
    return ctx.usage.settings();
  },
  'usage.configure': (ctx, conn, p) => {
    local(conn);
    return ctx.usage.configure(fields(p, ['change']).change);
  },
  'usage.summary': (ctx, conn, p) => {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客不能查看环境用量');
    const params = fields(p, ['source', 'days']);
    const source = params.source === undefined ? 'marina' : params.source;
    if (source !== 'marina' && source !== 'history') invalid('未知的用量来源');
    if (source === 'history') {
      local(conn);
      if (!conn.scopes.includes('settings:write')) throw new RpcError('permission_denied', '读取历史需要本机设置权限');
    }
    return ctx.usage.summary(optionalInt(params, 'days', 1, 365) ?? 30, source);
  },
};
