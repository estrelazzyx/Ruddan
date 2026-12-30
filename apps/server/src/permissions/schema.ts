/**
 * 权限模块自己的表。由 db.ensureSchema('permissions', …) 管理，与核心表互不干扰。
 * 只能往数组末尾追加，不能修改已经用过的条目。
 */
export const PERMISSIONS_SCHEMA: readonly string[] = [
  `
  CREATE TABLE permission_defaults (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    mode TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE project_mode_overrides (
    project_root TEXT PRIMARY KEY,
    mode TEXT NOT NULL,
    confirmed_at INTEGER NOT NULL
  );

  CREATE TABLE permission_default_changes (
    nonce TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    project_root TEXT,
    from_mode TEXT,
    to_mode TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE thread_modes (
    thread_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL,
    changed_at INTEGER NOT NULL,
    change_seq INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE permission_requests (
    thread_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    options TEXT NOT NULL,
    option_outcomes TEXT,
    agent_name TEXT,
    detail TEXT,
    mode_at_request TEXT NOT NULL,
    decision TEXT NOT NULL,
    status TEXT NOT NULL,
    outcome TEXT,
    answer TEXT,
    actor TEXT,
    created_at INTEGER NOT NULL,
    answered_at INTEGER,
    PRIMARY KEY (thread_id, request_id)
  );
  CREATE INDEX permission_requests_open ON permission_requests(thread_id, status);

  CREATE TABLE approval_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    request_id TEXT,
    audit_action TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor TEXT,
    option_id TEXT,
    mode TEXT NOT NULL,
    agent_name TEXT,
    detail TEXT,
    at INTEGER NOT NULL
  );
  CREATE INDEX approval_audit_thread ON approval_audit(thread_id, id);
  `,
];
