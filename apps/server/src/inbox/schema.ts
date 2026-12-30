/**
 * 待办模块自己的表。由 db.ensureSchema('inbox', …) 管理，与核心表互不干扰。
 * 只能往数组末尾追加，不能修改已经用过的条目。
 */
export const INBOX_SCHEMA: readonly string[] = [
  `
  CREATE TABLE inbox_snoozes (
    item_key TEXT PRIMARY KEY,
    snoozed_at INTEGER NOT NULL,
    until_at INTEGER NOT NULL
  );

  CREATE TABLE inbox_dismissals (
    item_key TEXT PRIMARY KEY,
    dismissed_at INTEGER NOT NULL
  );

  CREATE TABLE inbox_revision (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  // 第 2 版：等待超时升级出来的待办（FR-INB-10），由收件箱自己存。
  `
  CREATE TABLE inbox_raised (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    summary TEXT NOT NULL,
    since INTEGER NOT NULL,
    raised_at INTEGER NOT NULL,
    resolved_at INTEGER,
    resolution TEXT
  );
  CREATE INDEX inbox_raised_open ON inbox_raised(thread_id, resolved_at);
  `,
];
