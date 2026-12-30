import { createHash, randomUUID } from 'node:crypto';
import { RpcError, type TriggerEdit, type TriggerListing, type TriggerRule, type TriggerRun, type TriggerView } from '@marina/contracts';
import type { ExternalContent } from '@marina/trigger-core';
import type { Orchestrator } from '../orchestrator/index.ts';
import { invalid, optionalText, textOf } from '../params.ts';
import { TriggerFlows } from './flow.ts';
import { HookKeys } from './keys.ts';
import { checked, checkTarget, due, editOf, preview, ruleOf } from './rules.ts';

export interface StoredRule {
  id: string;
  revision: string;
  rule: TriggerRule;
  enabled: boolean;
  nextAt: number | null;
  hook: string | null;
  keyfile: string | null;
}

function decode(row: Record<string, unknown>): StoredRule {
  return { ...row, rule: JSON.parse(String(row.rule)), enabled: !!row.enabled } as StoredRule;
}

export const openStates = "('queued','checking','running','waiting')";
// 核对整个流程。首个智能体完成后，后面的审批、验证或其他智能体可能仍在等待。
const protectEvent = `r.state IN ${openStates} OR r.state='unconfirmed' OR EXISTS (
  SELECT 1 FROM trigger_flows f WHERE f.rootId=r.id AND
    (f.phase!='done' OR json_extract(f.trace,'$[#-1].state')='unconfirmed')
)`;
export const conflict = () => new RpcError('conflict', '配置已变化，请刷新后确认。');
export const digest = (s: string) => createHash('sha256').update(s).digest('hex');

export class TriggerRepository {
  readonly db;
  readonly core: Orchestrator;
  readonly keys: HookKeys;
  readonly flows: TriggerFlows;

  constructor(core: Orchestrator, dataDir: string) {
    this.core = core;
    this.db = core.store.db.raw;
    this.keys = new HookKeys(dataDir);
    core.store.db.ensureSchema('triggers', [`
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
    this.flows = new TriggerFlows(this);
  }

  activeAccounts() {
    const rows = this.db.prepare(`SELECT DISTINCT json_extract(rule,'$.providerInstanceId') AS account
      FROM trigger_rules WHERE enabled=1 AND json_type(rule,'$.providerInstanceId')='text'
      UNION SELECT json_extract(s.value,'$.providerInstanceId') FROM trigger_rules r, json_each(r.rule,'$.steps') s
        WHERE r.enabled=1 AND json_type(s.value,'$.providerInstanceId')='text'`).all();
    return new Set(rows.map(row => String(row.account)));
  }

  find(id: string) {
    const row = this.db.prepare('SELECT * FROM trigger_rules WHERE id=?').get(id);
    return row && decode(row);
  }

  byHook(hook: string) {
    const row = this.db.prepare('SELECT * FROM trigger_rules WHERE hook=? AND enabled=1').get(hook);
    return row && decode(row);
  }

  live(id: string, revision: string) {
    const item = this.find(id);
    return item?.enabled && item.revision === revision && item.rule.environmentId === this.core.environment.id ? item : null;
  }

  private current(edit: TriggerEdit) {
    const item = this.find(edit.id);
    if (!item || item.revision !== edit.expectedRevision) throw conflict();
    return item;
  }

  private view(item: StoredRule): TriggerView {
    const { id, enabled, revision, nextAt, hook, keyfile, rule } = item;
    const accountLabel = rule.providerInstanceId ? this.core.modules.profiles?.find(rule.providerInstanceId)?.label : undefined;
    const stepAccounts = rule.steps?.map(step => step.kind === 'agent' && step.providerInstanceId ?
      this.core.modules.profiles?.find(step.providerInstanceId)?.label ?? null : null);
    return { ...rule, id, revision, enabled, nextAt, accountLabel,
      ...(stepAccounts?.some(Boolean) ? { stepAccounts } : {}),
      ...(hook ? { hookPath: '/api/hooks/' + hook } : {}),
      ...(keyfile ? { keyReady: !!this.keys.read(keyfile) } : {}),
    };
  }

  list(hostUrl: string): TriggerListing {
    return {
      environmentId: this.core.environment.id, environmentName: this.core.environment.name, hostUrl,
      rules: this.db.prepare('SELECT * FROM trigger_rules ORDER BY rowid DESC').all().map(row => this.view(decode(row))),
      runs: (this.db.prepare(`SELECT id,ruleId,name,kind,scheduledAt,state,threadId,
        EXISTS(SELECT 1 FROM trigger_flows WHERE rootId=trigger_runs.id) AS linked FROM trigger_runs
        WHERE kind!='step' AND (state IN ` + openStates + ` OR id IN (SELECT rootId FROM trigger_flows WHERE phase!='done')
          OR rowid IN (SELECT rowid FROM trigger_runs WHERE kind!='step' ORDER BY rowid DESC LIMIT 50))
        ORDER BY rowid DESC`).all() as unknown as (TriggerRun & { linked: number })[])
        .map(({ linked, ...run }) => linked ? this.flows.view(run) : run),
    };
  }

  private cancel(id: string) {
    this.flows.cancel(id);
    this.db.prepare(`UPDATE trigger_runs SET state='cancelled',content=NULL
      WHERE ruleId=? AND state IN ('queued','checking')`).run(id);
  }

  save(raw: unknown, now: number) {
    const p = checked(raw, ['commandId', 'edit', 'rule', 'secret']);
    const command = textOf(p, 'commandId');
    const edit = p.edit === undefined ? null : editOf(checked(p.edit, ['id', 'expectedRevision']));
    const rule = ruleOf(this.core, p.rule);
    preview(rule.when, now, 1);
    const secret = optionalText(p, 'secret', 256);
    const signed = rule.when.kind === 'webhook' && rule.when.signed;
    if (!signed && secret !== undefined) invalid('仅签名 Webhook 可以提供密钥。');
    // 请求摘要不含密钥或其散列。重复提交时仅与已落盘的密钥核对。
    const request = digest(JSON.stringify([edit, rule, secret !== undefined]));
    const prior = this.db.prepare('SELECT * FROM trigger_changes WHERE command=?').get(command);
    if (prior) {
      const saved = this.find(String(prior.ruleId));
      if (!saved || prior.request !== request || prior.revision !== saved.revision ||
          (secret !== undefined && !this.keys.read(saved.keyfile)?.equals(Buffer.from(secret)))) throw conflict();
      return this.view(saved);
    }
    const old = edit ? this.current(edit) : null;
    if (!old && Number(this.db.prepare('SELECT COUNT(*) n FROM trigger_rules').get()?.n) >= 50) {
      invalid('这台主机最多保存 50 个触发器。');
    }
    if (signed && secret === undefined && !this.keys.read(old?.keyfile ?? null)) invalid('请先设置签名密钥。');
    const keyfile = secret !== undefined ? this.keys.write(secret) : signed ? old!.keyfile : null;
    // 地址与配置一起轮换。旧来源不能悄悄把事件送进其他项目或账号。
    const item: StoredRule = { id: old?.id ?? randomUUID(), revision: randomUUID(), rule, enabled: false,
      nextAt: null, hook: rule.when.kind === 'webhook' ? randomUUID() : null, keyfile };
    try {
      this.core.store.db.transaction(() => {
        this.cancel(item.id);
        this.db.prepare(`INSERT INTO trigger_rules VALUES(?,?,?,0,NULL,?,?) ON CONFLICT(id) DO UPDATE SET
          revision=excluded.revision,rule=excluded.rule,enabled=0,nextAt=NULL,hook=excluded.hook,keyfile=excluded.keyfile`)
          .run(item.id, item.revision, JSON.stringify(rule), item.hook, keyfile);
        this.db.prepare('INSERT INTO trigger_changes VALUES(?,?,?,?)').run(command, item.id, item.revision, request);
      });
    } catch (err) {
      if (secret !== undefined) this.keys.discard(keyfile);
      throw err;
    }
    if (old && old.keyfile !== keyfile) this.keys.discard(old.keyfile);
    return this.view(item);
  }

  setEnabled(raw: unknown, now: number) {
    const p = checked(raw, ['id', 'expectedRevision', 'enabled']);
    if (typeof p.enabled !== 'boolean') invalid('请明确选择是否启用。');
    const item = this.current(editOf(p));
    if (item.enabled === p.enabled) return this.view(item);
    const { rule } = item;
    if (p.enabled) {
      checkTarget(this.core, rule);
      if (rule.when.kind === 'webhook' && rule.when.signed && !this.keys.read(item.keyfile)) {
        invalid('签名密钥不可用，请重新设置。');
      }
    }
    item.enabled = p.enabled;
    item.revision = randomUUID();
    item.nextAt = item.enabled ? preview(rule.when, now, 1)[0] ?? null : null;
    this.core.store.db.transaction(() => {
      this.cancel(item.id);
      this.db.prepare('UPDATE trigger_rules SET revision=?,enabled=?,nextAt=? WHERE id=?')
        .run(item.revision, Number(item.enabled), item.nextAt, item.id);
    });
    return this.view(item);
  }

  remove(raw: unknown) {
    const item = this.current(editOf(checked(raw, ['id', 'expectedRevision'])));
    this.core.store.db.transaction(() => {
      this.cancel(item.id);
      this.db.prepare('DELETE FROM trigger_seen WHERE ruleId=?').run(item.id);
      this.db.prepare('DELETE FROM trigger_event_runs WHERE runId IN (SELECT id FROM trigger_runs WHERE ruleId=?)').run(item.id);
      this.db.prepare('DELETE FROM trigger_rules WHERE id=?').run(item.id);
    });
    this.keys.discard(item.keyfile);
  }

  full(ruleId: string) {
    const counts = this.db.prepare(`SELECT count(*) AS n, sum(ruleId=?) AS own FROM trigger_runs WHERE
      (state IN ` + openStates + ` AND id NOT IN (SELECT runId FROM trigger_flows WHERE phase!='done'))
      OR id IN (SELECT rootId FROM trigger_flows WHERE phase!='done')`).get(ruleId);
    return Number(counts?.n) >= 36 || Number(counts?.own) >= 12;
  }

  enqueue(item: StoredRule, at: number, kind: TriggerRun['kind'], content?: ExternalContent, skipped = false) {
    const id = randomUUID();
    const state = skipped ? 'skipped' : this.full(item.id) ? 'busy' : 'queued';
    this.db.prepare(`INSERT INTO trigger_runs(id,ruleId,revision,name,kind,scheduledAt,state,content)
      VALUES(?,?,?,?,?,?,?,?)`).run(id, item.id, item.revision, item.rule.name, kind, at, state,
        state === 'queued' && content ? JSON.stringify(content) : null);
    if (state === 'queued') this.flows.attach(item, id);
    return id;
  }

  protectedWebhook(ruleId: string, event: string) {
    return !!this.db.prepare(`SELECT 1 FROM trigger_uncertain_events WHERE ruleId=? AND event=?
      UNION ALL SELECT 1 FROM trigger_event_runs e JOIN trigger_runs r ON r.id=e.runId
      WHERE e.event=? AND r.ruleId=? AND (${protectEvent}) LIMIT 1`).get(ruleId, event, event, ruleId);
  }

  collect(now: number) {
    return this.core.store.db.transaction(() => {
      // 重启前游标可能已经推进但尚未创建对话。旧的排队项与本次新增时间共用同一上限。
      const rows = this.db.prepare(`SELECT * FROM trigger_rules WHERE enabled=1 AND nextAt IS NOT NULL AND
        (nextAt<=? OR id IN (SELECT ruleId FROM trigger_runs WHERE state='queued')) ORDER BY nextAt`).all(now);
      for (const row of rows) {
        const item = decode(row);
        const { nextAt, runs } = due(item.id, item.rule, item.nextAt!, now);
        const when = item.rule.when;
        if (when.kind === 'webhook') continue;
        const queued = this.db.prepare(`SELECT id,scheduledAt FROM trigger_runs
          WHERE ruleId=? AND revision=? AND state='queued' AND kind!='step' ORDER BY scheduledAt DESC`).all(item.id, item.revision);
        const keep = (when.misfire === 'catchUp' ? when.maxCatchUp : 1) - runs.length;
        queued.forEach((pending, i) => {
          const late = now - Number(pending.scheduledAt) >= 60000;
          if (i >= keep || (late && when.misfire === 'skip')) {
            this.db.prepare("UPDATE trigger_runs SET state='skipped' WHERE id=?").run(String(pending.id));
          } else if (late) {
            this.db.prepare("UPDATE trigger_runs SET kind='catchUp' WHERE id=?").run(String(pending.id));
          }
        });
        if (item.nextAt! > now) continue;
        if (!runs.length) this.enqueue(item, item.nextAt!, 'scheduled', undefined, true);
        for (const run of runs) this.enqueue(item, run.scheduledAt, now - run.scheduledAt >= 60000 ? 'catchUp' : run.kind);
        this.db.prepare('UPDATE trigger_rules SET nextAt=?,enabled=? WHERE id=?').run(nextAt, Number(nextAt !== null), item.id);
      }
      return rows.length;
    });
  }

  prune(now: number) {
    this.db.prepare('DELETE FROM trigger_seen WHERE expiry<=?').run(now);
    this.db.prepare(`DELETE FROM trigger_runs WHERE state NOT IN ` + openStates +
      ` AND id NOT IN (SELECT rootId FROM trigger_flows WHERE phase!='done')
        AND id NOT IN (SELECT runId FROM trigger_flows WHERE phase!='done')
        AND rowid < (SELECT rowid FROM trigger_runs ORDER BY rowid DESC LIMIT 1 OFFSET 999)`).run();
    this.db.prepare(`DELETE FROM trigger_flows WHERE phase='done'
      AND NOT EXISTS (SELECT 1 FROM trigger_runs WHERE id=rootId)`).run();
    this.db.prepare(`DELETE FROM trigger_event_runs WHERE NOT EXISTS (
      SELECT 1 FROM trigger_runs r WHERE r.id=trigger_event_runs.runId AND (${protectEvent})
    )`).run();
  }
}
