import {
  DEFAULT_ENVIRONMENT_SETTINGS, RpcError, TELEMETRY_ITEMS,
  type EnvironmentSettings, type TelemetrySnapshot, type TelemetrySwitch,
} from '@marina/contracts';
import type { Db } from './db.ts';
import type { Orchestrator } from './orchestrator/index.ts';
import type { AppContext, Connection } from './rpc.ts';
import { invalid, recordOf } from './params.ts';

// 每个选项只保存一组固定名称的整数。行存在表示已在本机明确选择该项。
// 版本和平台仅在导出时取值，库中不保存机器信息。
const metrics = {
  version: ['version'],
  operatingSystem: ['operatingSystem'],
  usageCounts: ['threadsCreated', 'turnsStarted'],
  featureUsage: ['approvalsRequested', 'questionsAsked', 'checkpointsSaved'],
  crashReports: ['uncaughtExceptions', 'unhandledRejections'],
} as const satisfies Record<TelemetrySwitch, readonly string[]>;
type Metric = (typeof metrics)[TelemetrySwitch][number];

export class LocalTelemetry {
  private readonly db: Db;
  private readonly version: string;
  private readonly enabled: EnvironmentSettings['telemetry'] = { ...DEFAULT_ENVIRONMENT_SETTINGS.telemetry };
  private core: Orchestrator | null = null;
  private unsubscribe: (() => void) | null = null;
  private monitoring = false;

  constructor(db: Db, version: string) {
    this.db = db;
    this.version = version;
    db.ensureSchema('local_telemetry', [`CREATE TABLE local_telemetry(
      metric TEXT PRIMARY KEY, total INTEGER NOT NULL DEFAULT 0 CHECK(total >= 0)
    )`]);
    const stored = new Set(db.raw.prepare('SELECT metric FROM local_telemetry').all().map(row => row.metric));
    for (const key of TELEMETRY_ITEMS) this.enabled[key] = metrics[key].every(name => stored.has(name));
  }

  selection() { return { ...this.enabled }; }

  attach(core: Orchestrator) {
    this.core = core;
    this.syncListeners();
  }

  configure(item: TelemetrySwitch, enabled: boolean) {
    if (!this.core) throw new RpcError('conflict', '服务正在关闭');
    if (this.enabled[item] === enabled) return;
    this.db.transaction(() => {
      const remove = this.db.raw.prepare('DELETE FROM local_telemetry WHERE metric=?');
      const add = this.db.raw.prepare('INSERT INTO local_telemetry(metric) VALUES(?)');
      for (const name of metrics[item]) {
        remove.run(name);
        if (enabled) add.run(name);
      }
    });
    this.enabled[item] = enabled;
    this.syncListeners();
  }

  private increment(name: Metric) {
    // 未选择时没有可更新的行。统计写入失败不能中断回合，也不记录原始异常。
    try {
      this.db.raw.prepare('UPDATE local_telemetry SET total=total+1 WHERE metric=? AND total<9007199254740991').run(name);
    } catch { /* 不复制业务错误或进程异常。 */ }
  }

  private readonly onCrash = (_error: Error, origin: NodeJS.UncaughtExceptionOrigin) => {
    this.increment(origin === 'unhandledRejection' ? 'unhandledRejections' : 'uncaughtExceptions');
  };

  private syncListeners() {
    const count = this.enabled.usageCounts || this.enabled.featureUsage;
    if (this.core && count && !this.unsubscribe) {
      this.unsubscribe = this.core.subscribe(({ payload }) => {
        switch (payload.type) {
          case 'thread.created': if (this.enabled.usageCounts) this.increment('threadsCreated'); break;
          case 'turn.started': if (this.enabled.usageCounts) this.increment('turnsStarted'); break;
          case 'permission.request': if (this.enabled.featureUsage) this.increment('approvalsRequested'); break;
          case 'question': if (this.enabled.featureUsage) this.increment('questionsAsked'); break;
          case 'checkpoint.saved': if (this.enabled.featureUsage) this.increment('checkpointsSaved'); break;
        }
      });
    } else if (!this.core || !count) {
      this.unsubscribe?.();
      this.unsubscribe = null;
    }
    // 仅观察主机未捕获异常，不接管默认退出流程，也不读取异常正文。
    const monitor = !!this.core && this.enabled.crashReports;
    if (monitor !== this.monitoring) {
      if (monitor) process.on('uncaughtExceptionMonitor', this.onCrash);
      else process.off('uncaughtExceptionMonitor', this.onCrash);
      this.monitoring = monitor;
    }
  }

  snapshot(): TelemetrySnapshot {
    const data: TelemetrySnapshot = { schemaVersion: 1 };
    const value = (key: Metric) => {
      const total = this.db.raw.prepare('SELECT total FROM local_telemetry WHERE metric=?').get(key)?.total;
      return typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? total : 0;
    };
    if (this.enabled.version) data.version = /^\d{1,8}\.\d{1,8}\.\d{1,8}(?=[+-]|$)/.exec(this.version)?.[0] ?? 'unknown';
    if (this.enabled.operatingSystem) data.operatingSystem = process.platform;
    if (this.enabled.usageCounts) data.usageCounts = { threadsCreated: value('threadsCreated'), turnsStarted: value('turnsStarted') };
    if (this.enabled.featureUsage) data.featureUsage = {
      approvalsRequested: value('approvalsRequested'), questionsAsked: value('questionsAsked'), checkpointsSaved: value('checkpointsSaved'),
    };
    if (this.enabled.crashReports) data.crashReports = {
      uncaughtExceptions: value('uncaughtExceptions'), unhandledRejections: value('unhandledRejections'),
    };
    return data;
  }

  close() {
    this.core = null;
    this.syncListeners();
  }
}

function onHost(conn: Connection) {
  return !conn.transport && conn.sessionId === undefined && conn.restrictToThread === undefined && !conn.pending;
}

/** 远程设置页保留兼容的布尔字段，不公开主机实际授权项。 */
export function settingsForConnection(conn: Connection, settings: EnvironmentSettings): EnvironmentSettings {
  return onHost(conn) ? settings : { ...settings, telemetry: { ...DEFAULT_ENVIRONMENT_SETTINGS.telemetry } };
}

export function localTelemetryOnly(conn: Connection) {
  if (!onHost(conn)) throw new RpcError('permission_denied', '仅可在本机管理或导出使用数据');
}

export const telemetryHandlers = {
  'telemetry.configure': (ctx: AppContext, conn: Connection, params: unknown) => {
    localTelemetryOnly(conn);
    const input = recordOf(params);
    const item = TELEMETRY_ITEMS.find(key => key === input.item);
    if (!item || typeof input.enabled !== 'boolean' || Object.keys(input).length !== 2) invalid('请逐项选择使用数据');
    try { ctx.telemetry.configure(item, input.enabled); }
    catch (error) {
      if (error instanceof RpcError) throw error;
      throw new RpcError('internal', '无法保存本机使用数据设置');
    }
    return { settings: ctx.settings.get() };
  },
  'telemetry.export': (ctx: AppContext, conn: Connection, params: unknown) => {
    localTelemetryOnly(conn);
    if (Object.keys(recordOf(params)).length) invalid('导出使用数据无需参数');
    try { return ctx.telemetry.snapshot(); }
    catch { throw new RpcError('internal', '无法读取本机使用数据'); }
  },
};
