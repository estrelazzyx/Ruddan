import type { Db } from '../db.ts';

/** 在恢复时也检查任务记录，删除配置不代表所有已送达的任务都已结束。 */
export function prepareTriggers(db: Db): boolean {
  db.ensureSchema('triggers', [`
    CREATE TABLE trigger_rules (
      id TEXT PRIMARY KEY, revision TEXT NOT NULL, rule TEXT NOT NULL, enabled INTEGER NOT NULL,
      nextAt INTEGER, hook TEXT UNIQUE, keyfile TEXT
    );
    CREATE INDEX trigger_next ON trigger_rules(nextAt) WHERE enabled=1;
    CREATE TABLE trigger_changes (command TEXT PRIMARY KEY, ruleId TEXT NOT NULL, revision TEXT NOT NULL, request TEXT NOT NULL);
    CREATE TABLE trigger_runs (
      id TEXT PRIMARY KEY, ruleId TEXT NOT NULL, revision TEXT NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL, scheduledAt INTEGER NOT NULL, state TEXT NOT NULL, content TEXT,
      threadId TEXT UNIQUE, cursor INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX trigger_open ON trigger_runs(state,ruleId);
    CREATE UNIQUE INDEX trigger_schedule ON trigger_runs(ruleId,revision,scheduledAt) WHERE kind!='webhook';
    CREATE TABLE trigger_seen (
      ruleId TEXT NOT NULL, event TEXT NOT NULL, receipt TEXT UNIQUE, at INTEGER NOT NULL, expiry INTEGER NOT NULL,
      PRIMARY KEY(ruleId,event)
    );
    CREATE INDEX trigger_recent ON trigger_seen(ruleId,at);
    CREATE INDEX trigger_expiry ON trigger_seen(expiry);
  `, `
    CREATE TABLE trigger_event_runs (
      event TEXT NOT NULL, runId TEXT NOT NULL, PRIMARY KEY(event,runId)
    ) WITHOUT ROWID;
    -- 旧版没有保存对应关系。同一毫秒内无法区分的旧回执，等该批任务都结束再释放。
    INSERT INTO trigger_event_runs(event,runId)
      SELECT s.event,r.id FROM trigger_seen s JOIN trigger_runs r
      ON r.ruleId=s.ruleId AND r.scheduledAt=s.at AND r.kind='webhook';
  `, `
    -- 待核实的投递可能已经执行。历史滚动时只保留同一规则下的事件摘要。
    CREATE TABLE trigger_uncertain_events (
      ruleId TEXT NOT NULL REFERENCES trigger_rules(id) ON DELETE CASCADE,
      event TEXT NOT NULL, PRIMARY KEY(ruleId,event)
    ) WITHOUT ROWID;
    CREATE TRIGGER remember_uncertain_webhook BEFORE DELETE ON trigger_runs
      WHEN OLD.kind='webhook' AND (OLD.state='unconfirmed' OR EXISTS (
        SELECT 1 FROM trigger_flows f WHERE f.rootId=OLD.id AND f.phase='done'
          AND json_extract(f.trace,'$[#-1].state')='unconfirmed'
      ))
      BEGIN
        INSERT OR IGNORE INTO trigger_uncertain_events(ruleId,event)
        SELECT OLD.ruleId,event FROM trigger_event_runs WHERE runId=OLD.id;
      END;
  `]);
  db.ensureSchema('trigger_flows', [`
    CREATE TABLE trigger_flows (
      rootId TEXT PRIMARY KEY, ruleId TEXT NOT NULL, revision TEXT NOT NULL, token TEXT NOT NULL,
      runId TEXT UNIQUE, phase TEXT NOT NULL, total INTEGER NOT NULL, trace TEXT NOT NULL, proof TEXT
    );
    CREATE INDEX flow_open ON trigger_flows(ruleId) WHERE phase!='done';
    DROP INDEX trigger_schedule;
    CREATE UNIQUE INDEX trigger_schedule ON trigger_runs(ruleId,revision,scheduledAt)
      WHERE kind IN ('scheduled','catchUp');
  `]);
  return !!db.raw.prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM trigger_rules)
    OR EXISTS (SELECT 1 FROM trigger_runs)
    OR EXISTS (SELECT 1 FROM trigger_flows)`).get();
}
