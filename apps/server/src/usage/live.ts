import type { ThreadEventPayload, UsagePrice, UsageSummary } from '@marina/contracts';
import type { Db } from '../db.ts';
import { LimitWindows } from './limits.ts';
import { modelName, PROVIDER, UsageTotals } from './pricing.ts';

const turnModel = `payload GLOB '{"type":"user.message",*' AND json_type(payload,'$.model')='text'`;
export const usageIndexes = `
  CREATE INDEX usage_model_switch ON events(stream_id, seq DESC) WHERE ${turnModel};`;

// 只持有计量事件的引用，避免复制对话与原始日志。首次迁移回填一次，
// 此后随同写入事件的事务新增索引。清理后延长保留期不会重新索引旧记录。
export const usageRetention = `
  DROP INDEX IF EXISTS usage_event_time;
  CREATE TABLE usage_policy (id INTEGER PRIMARY KEY CHECK(id=1), days INTEGER NOT NULL CHECK(days BETWEEN 1 AND 365));
  INSERT INTO usage_policy VALUES(1,92);
  CREATE TABLE usage_history (
    stream_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(stream_id,seq), FOREIGN KEY(stream_id,seq) REFERENCES events(stream_id,seq) ON DELETE CASCADE
  ) WITHOUT ROWID;
  CREATE INDEX usage_history_time ON usage_history(at DESC,seq DESC);
  INSERT INTO usage_history SELECT stream_id,seq,at FROM events
    WHERE json_extract(payload,'$.type') IN ('usage','rate.limited','usage.limits');
  CREATE TRIGGER usage_index_insert AFTER INSERT ON events
    WHEN json_extract(NEW.payload,'$.type') IN ('usage','rate.limited')
    BEGIN INSERT INTO usage_history VALUES(NEW.stream_id,NEW.seq,NEW.at); END;
  CREATE TABLE usage_windows (
    stream_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, at INTEGER NOT NULL, snapshot TEXT NOT NULL
  );`;

const MAX_EVENTS = 100_000;

function identity(row: { driver_id?: unknown; provider_instance_id?: unknown }, profiles: Map<string, string>) {
  const driver = String(row.driver_id);
  const provider = PROVIDER.test(driver) ? modelName(driver) : 'unknown';
  const id = modelName(row.provider_instance_id);
  const instance = profiles.get(String(row.provider_instance_id)) ?? (id === 'unknown' ? null : id);
  return { provider, label: instance === null ? provider : provider + ' · ' + instance };
}

export function liveSummary(db: Db, prices: UsagePrice[], since: number, until: number, retentionDays: number): UsageSummary {
  const totals = new UsageTotals(prices);
  const windows = new LimitWindows();
  const profiles = new Map<string, string>();
  // 只列已配置的显示名，避免把实例设置传给远端或为每条用量单独查询。
  if (db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='instance_homes'").get()) {
    for (const row of db.raw.prepare('SELECT id,label FROM provider_instances JOIN instance_homes USING (id)').iterate()) {
      profiles.set(String(row.id), String(row.label));
    }
  }
  // 账号窗口是当前快照，不随历史统计日期缩短而消失。
  for (const row of db.raw.prepare(`SELECT driver_id,provider_instance_id,snapshot,at FROM usage_windows
      WHERE at BETWEEN ? AND ? ORDER BY at DESC, rowid DESC`)
    .iterate(until - retentionDays * 86_400_000, until)) {
    windows.add(identity(row, profiles).label, Number(row.at), JSON.parse(String(row.snapshot)), until);
  }
  // 旧事件没有模型快照。只读切换时的模型名，首次切换之前的型号无法还原时保留未知。
  const previous = db.raw.prepare(`SELECT json_extract(payload,'$.model') AS model FROM events
    WHERE stream_id=? AND seq<? AND ${turnModel} ORDER BY seq DESC LIMIT 1`);
  const switches = db.raw.prepare(`SELECT 1 FROM events WHERE stream_id=? AND ${turnModel} LIMIT 1`);
  const events = db.raw.prepare(`SELECT h.stream_id, h.seq, h.at, e.payload, h.driver_id, h.provider_instance_id, h.model
    FROM usage_history h JOIN events e ON e.stream_id=h.stream_id AND e.seq=h.seq
    WHERE h.at BETWEEN ? AND ? ORDER BY h.at DESC, h.seq DESC LIMIT ?`);
  let count = 0;
  for (const row of events.iterate(since, until, MAX_EVENTS + 1)) {
    if (++count > MAX_EVENTS) break;
    const event = JSON.parse(String(row.payload)) as ThreadEventPayload;
    const { provider, label } = identity(row, profiles);
    if (event.type === 'usage') {
      let model = event.model;
      if (model === undefined) {
        const before = previous.get(row.stream_id!, row.seq!);
        model = (before ? before.model : switches.get(row.stream_id!) ? null : row.model) as string | null;
      }
      totals.add(provider, label, modelName(model), event);
    } else if (event.type === 'usage.limits' || event.type === 'rate.limited') {
      windows.add(label, Number(row.at), event, until);
    }
  }
  return { source: 'marina', retentionDays, byProvider: totals.result(), limits: windows.result(), truncated: totals.truncated || count > MAX_EVENTS };
}

// 同一线程可能续接失败后改用新会话。只在上报当时记录已有的 UUID，
// 不从现有线程倒推旧记录的归属，也不把这个标识带出主机。
export const usageSession = `
  ALTER TABLE usage_history ADD COLUMN session_id TEXT;
  DROP TRIGGER usage_index_insert;
  CREATE TRIGGER usage_index_insert AFTER INSERT ON events
    WHEN json_extract(NEW.payload,'$.type') IN ('usage','rate.limited')
    BEGIN
      INSERT INTO usage_history(stream_id,seq,at,session_id)
        VALUES(NEW.stream_id,NEW.seq,NEW.at,
          (SELECT lower(resume_session_id) FROM threads WHERE id=NEW.stream_id AND driver_id IN ('codex','claude')
            AND length(resume_session_id)=36 AND resume_session_id NOT GLOB '*[^a-fA-F0-9-]*'));
    END;`;

/** 切换身份前的用量留在原账号下。只迁移仍在保留期的索引，不重新扫描已清理的事件。 */
export const usageIdentity = `
  ALTER TABLE usage_history ADD COLUMN driver_id TEXT;
  ALTER TABLE usage_history ADD COLUMN provider_instance_id TEXT;
  ALTER TABLE usage_history ADD COLUMN model TEXT;
  UPDATE usage_history SET (driver_id,provider_instance_id,model) =
    (SELECT driver_id,provider_instance_id,model FROM threads WHERE id=usage_history.stream_id);
  DROP TRIGGER usage_index_insert;
  CREATE TRIGGER usage_index_insert AFTER INSERT ON events
    WHEN json_extract(NEW.payload,'$.type') IN ('usage','rate.limited')
    BEGIN
      INSERT INTO usage_history(stream_id,seq,at,session_id,driver_id,provider_instance_id,model)
      SELECT NEW.stream_id,NEW.seq,NEW.at,
        CASE WHEN driver_id IN ('codex','claude') AND length(resume_session_id)=36
          AND resume_session_id NOT GLOB '*[^a-fA-F0-9-]*' THEN lower(resume_session_id) END,
        driver_id,provider_instance_id,model FROM threads WHERE id=NEW.stream_id;
    END;
  ALTER TABLE usage_windows RENAME TO previous_usage_windows;
  CREATE TABLE usage_windows (
    stream_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    driver_id TEXT NOT NULL, provider_instance_id TEXT NOT NULL,
    at INTEGER NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(stream_id,driver_id,provider_instance_id)
  );
  INSERT INTO usage_windows SELECT w.stream_id,t.driver_id,coalesce(t.provider_instance_id,''),w.at,w.snapshot
    FROM previous_usage_windows w JOIN threads t ON t.id=w.stream_id;
  DROP TABLE previous_usage_windows;`;

export function matchingSamples(db: Db, provider: string, since: number, until: number) {
  const statement = db.raw.prepare(`SELECT h.session_id, h.at, e.payload FROM usage_history h
    JOIN threads t ON t.id=h.stream_id JOIN events e ON e.stream_id=h.stream_id AND e.seq=h.seq
    WHERE h.at BETWEEN ? AND ? AND h.session_id IS NOT NULL AND h.driver_id=? AND t.state='idle'
    ORDER BY h.at DESC,h.seq DESC LIMIT ?`);
  const rows = [];
  for (const row of statement.iterate(since, until, provider, MAX_EVENTS + 1)) {
    if (rows.length >= MAX_EVENTS) return [];
    const event = JSON.parse(String(row.payload)) as ThreadEventPayload;
    if (event.type !== 'usage') continue;
    rows.push({ at: Number(row.at), model: modelName(event.model), sessionId: String(row.session_id),
      inputTokens: event.inputTokens, outputTokens: event.outputTokens,
      cachedTokens: event.cachedTokens, cacheWriteTokens: event.cacheWriteTokens, cacheWrite1hTokens: event.cacheWrite1hTokens });
  }
  return rows;
}
