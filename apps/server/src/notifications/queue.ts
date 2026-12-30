import type { Notice, NotificationKind, RpcParams } from '@marina/contracts';
import { clip, type NotificationQueue, type NotificationRecord } from '@marina/notify-core';
import { redact } from '@marina/git-core';
import type { Db } from '../db.ts';
import { invalid, optionalInt, recordOf } from '../params.ts';

const select = `SELECT n.revision, n.id, n.thread_id threadId, n.kind, n.item_id itemId, n.at, n.state,
  n.changed_at stateChangedAt, n.delivered_at deliveredAt, t.title threadTitle
  FROM notifications n JOIN threads t ON t.id=n.thread_id`;

function title(value: string | null) {
  return value ? clip(redact(value).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()) : null;
}

/** 只存标识与时间。标题在需要时从线程读取，不复制提问、指令、路径和工具输出。 */
export class NoticeQueue implements NotificationQueue {
  readonly db: Db;
  private readonly environmentId: string;
  constructor(db: Db, environmentId: string) {
    this.db = db;
    this.environmentId = environmentId;
    db.raw.exec(`
      CREATE TABLE IF NOT EXISTS notifications (
        revision INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        item_id TEXT, kind TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL,
        changed_at INTEGER NOT NULL, delivered_at INTEGER, reset_at INTEGER, muted INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS notification_thread ON notifications(thread_id, revision);
      CREATE INDEX IF NOT EXISTS notification_state ON notifications(state, changed_at);
    `);
  }
  private record(row: unknown): NotificationRecord {
    const item = row as NotificationRecord;
    return { ...item, threadTitle: title(item.threadTitle), environmentId: this.environmentId,
      requestId: null, projectRoot: null, summary: null };
  }
  put(record: NotificationRecord): NotificationRecord {
    const { id, threadId, itemId, kind, at, state, stateChangedAt, deliveredAt } = record;
    const changed = this.db.raw.prepare('UPDATE notifications SET state=?, changed_at=?, delivered_at=? WHERE id=?')
      .run(state, stateChangedAt, deliveredAt, id).changes;
    if (!changed) this.db.raw.prepare(`INSERT INTO notifications(id,thread_id,item_id,kind,at,state,changed_at,delivered_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(id, threadId, itemId, kind, at, state, stateChangedAt, deliveredAt);
    return this.get(id)!;
  }
  get(id: string) {
    const r = this.db.raw.prepare(select + ' WHERE n.id=?').get(id);
    return r ? this.record(r) : null;
  }
  has(id: string) { return !!this.db.raw.prepare('SELECT 1 FROM notifications WHERE id=?').get(id); }
  revision() {
    return Number(this.db.raw.prepare("SELECT seq FROM sqlite_sequence WHERE name='notifications'").get()?.seq ?? 0);
  }
  listAfter(after: number, limit: number) {
    return this.db.raw.prepare(select + ' WHERE n.revision>? ORDER BY n.revision LIMIT ?')
      .all(after, limit).map(row => this.record(row));
  }
  listUnresolved() {
    return this.db.raw.prepare(select + " WHERE n.state!='resolved' ORDER BY n.revision").all().map(row => this.record(row));
  }
  page(input: RpcParams<'notification.list'>, restrictToThread?: string) {
    const raw = recordOf(input);
    const after = optionalInt(raw, 'after', 0, Number.MAX_SAFE_INTEGER) ?? 0;
    const before = optionalInt(raw, 'before', 1, Number.MAX_SAFE_INTEGER) ?? Number.MAX_SAFE_INTEGER;
    const limit = optionalInt(raw, 'limit', 1, 200) ?? 50;
    if (raw.newestFirst !== undefined && typeof raw.newestFirst !== 'boolean') invalid('请检查通知排序方式');
    if (raw.alertsOnly !== undefined && typeof raw.alertsOnly !== 'boolean') invalid('请检查通知筛选方式');
    const scope = (restrictToThread === undefined ? '' : ' AND n.thread_id=?') +
      (raw.alertsOnly ? " AND n.muted=0 AND n.state='pending'" : '');
    const args = restrictToThread === undefined ? [] : [restrictToThread];
    const sort = raw.newestFirst ? ' DESC' : ' ASC';
    const rows = this.db.raw.prepare(select + ' WHERE n.revision>? AND n.revision<?' + scope + ' ORDER BY n.revision' + sort + ' LIMIT ?')
      .all(after, before, ...args, limit + 1);
    const revision = restrictToThread === undefined ? this.revision() :
      Number(this.db.raw.prepare('SELECT MAX(revision) AS seq FROM notifications WHERE thread_id=?').get(restrictToThread)?.seq ?? 0);
    const records = rows.slice(0, limit).map(row => {
      const { id, revision, threadId, itemId, kind, at, state, threadTitle } = this.record(row);
      return { id, revision, threadId, itemId, kind, at, state, threadTitle } satisfies Notice;
    });
    return { records, revision, hasMore: rows.length > limit };
  }
  mute(kind: NotificationKind) {
    this.db.raw.prepare("UPDATE notifications SET muted=1 WHERE kind=? AND state!='resolved'").run(kind);
  }
  sync(items: Set<string>, now: number) {
    const done = this.db.raw.prepare("UPDATE notifications SET state='resolved', changed_at=? WHERE id=?");
    for (const record of this.listUnresolved()) {
      if (record.itemId && !items.has(record.itemId)) done.run(now, record.id);
    }
  }
  resetQuota(now: number) {
    this.db.raw.prepare(`UPDATE notifications SET state='resolved', changed_at=?
      WHERE kind='quota' AND state!='resolved' AND reset_at<=?`).run(now);
  }
  prune(before: number) {
    this.db.raw.prepare("DELETE FROM notifications WHERE state='resolved' AND changed_at<?").run(before);
  }
  unsent(subscription: string, revisions: readonly number[], floor: number) {
    return this.db.raw.prepare(select + ` WHERE n.revision>? AND n.revision IN (SELECT value FROM json_each(?))
      AND n.muted=0 AND n.state='pending' AND NOT EXISTS (
        SELECT 1 FROM push_receipts p WHERE p.subscription=? AND p.revision=n.revision
      ) ORDER BY n.revision`).all(floor, JSON.stringify(revisions), subscription).map(row => this.record(row));
  }
}
