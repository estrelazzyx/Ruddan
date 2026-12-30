import { DatabaseSync } from 'node:sqlite';

// 只追加，不修改已经发布过的迁移。新结构写在数组末尾，user_version 记录当前版本。
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE streams (
    id TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL
  );

  CREATE TABLE events (
    stream_id TEXT NOT NULL REFERENCES streams(id),
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (stream_id, seq)
  );

  CREATE TABLE threads (
    id TEXT PRIMARY KEY REFERENCES streams(id),
    title TEXT NOT NULL,
    driver_id TEXT NOT NULL,
    command TEXT NOT NULL,
    cwd TEXT NOT NULL,
    env TEXT,
    state TEXT NOT NULL,
    state_reason TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE inbox_items (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    request_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    options TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER,
    resolution TEXT
  );
  CREATE INDEX inbox_items_open ON inbox_items(thread_id, resolved_at);
  CREATE UNIQUE INDEX inbox_items_request ON inbox_items(thread_id, request_id);

  CREATE TABLE command_receipts (
    command_id TEXT PRIMARY KEY,
    receipt TEXT NOT NULL
  );

  CREATE TABLE outbox_effects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    effect TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    last_error TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX outbox_effects_pending ON outbox_effects(status, id);
  `,
  // 线程补上项目、提供方实例、模式、工作树、轮次与可续接的会话标识。
  `
  ALTER TABLE threads ADD COLUMN project_root TEXT;
  ALTER TABLE threads ADD COLUMN provider_instance_id TEXT;
  ALTER TABLE threads ADD COLUMN model TEXT;
  ALTER TABLE threads ADD COLUMN mode TEXT NOT NULL DEFAULT 'supervised';
  ALTER TABLE threads ADD COLUMN workspace TEXT NOT NULL DEFAULT 'root';
  ALTER TABLE threads ADD COLUMN turn_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE threads ADD COLUMN resume_session_id TEXT;
  `,
];

/** node:sqlite 的薄封装：连接、迁移、事务。 */
export class Db {
  readonly raw: DatabaseSync;

  constructor(path: string) {
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode = WAL');
    this.raw.exec('PRAGMA synchronous = NORMAL');
    this.raw.exec('PRAGMA foreign_keys = ON');
  }

  migrate(): void {
    const row = this.raw.prepare('PRAGMA user_version').get() as { user_version: number };
    for (let version = row.user_version; version < MIGRATIONS.length; version += 1) {
      const sql = MIGRATIONS[version];
      if (sql === undefined) throw new Error(`missing migration ${version}`);
      this.transaction(() => {
        this.raw.exec(sql);
        this.raw.exec(`PRAGMA user_version = ${version + 1}`);
      });
    }
  }

  /**
   * 某个领域模块自己的表结构。各模块的迁移各管各的版本，互不干扰，
   * 所以并行的模块不需要改这个文件。核心表走上面的 MIGRATIONS。
   */
  ensureSchema(module: string, migrations: readonly (string | (() => void))[]): void {
    this.transaction(() => {
      this.raw.exec('CREATE TABLE IF NOT EXISTS schema_modules (name TEXT PRIMARY KEY, version INTEGER NOT NULL)');
      const row = this.raw.prepare('SELECT version FROM schema_modules WHERE name = ?').get(module) as
        | { version: number }
        | undefined;
      for (let version = row?.version ?? 0; version < migrations.length; version += 1) {
        const sql = migrations[version];
        if (sql === undefined) throw new Error(`missing migration for ${module}: ${version}`);
        if (typeof sql === 'function') sql();
        else this.raw.exec(sql);
        this.raw
          .prepare(
            'INSERT INTO schema_modules (name, version) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET version = excluded.version',
          )
          .run(module, version + 1);
      }
    });
  }

  /** 事务里的操作全部是同步的：要么全部提交，要么全部回滚。不允许嵌套。 */
  transaction<T>(fn: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      return result;
    } catch (error) {
      this.raw.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.raw.close();
  }
}
