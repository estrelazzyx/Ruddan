/**
 * 线程模块自己的表。由 db.ensureSchema('threads', …) 管理，与核心表互不干扰。
 * 只能往数组末尾追加，不能修改已经用过的条目。
 */
export const THREADS_SCHEMA: readonly string[] = [
  `
  CREATE TABLE thread_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    message_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  );
  CREATE UNIQUE INDEX thread_messages_key ON thread_messages(thread_id, message_key);
  CREATE INDEX thread_messages_pending ON thread_messages(thread_id, status, id);

  CREATE TABLE thread_holds (
    thread_id TEXT NOT NULL,
    hold_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, hold_id)
  );

  CREATE TABLE thread_meta (
    thread_id TEXT PRIMARY KEY,
    pinned INTEGER NOT NULL DEFAULT 0,
    last_activity_at INTEGER,
    reclaimed_count INTEGER NOT NULL DEFAULT 0,
    last_reclaimed_at INTEGER
  );
  `,
  // 会话休眠（FR-THR-13）：休眠的时刻与次数。标记只在休眠它的那个服务进程里有意义，启动时会清掉。
  `
  ALTER TABLE thread_meta ADD COLUMN hibernated_count INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE thread_meta ADD COLUMN hibernated_at INTEGER;
  `,
];
