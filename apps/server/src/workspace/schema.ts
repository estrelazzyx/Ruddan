/**
 * 工作区模块自己的表。由 db.ensureSchema('workspace', …) 管理，与核心表互不干扰。
 * 只能往数组末尾追加，不能修改已经用过的条目。
 */
export const WORKSPACE_SCHEMA: readonly string[] = [
  `
  CREATE TABLE worktrees (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE,
    project_root TEXT NOT NULL,
    path TEXT NOT NULL,
    branch TEXT NOT NULL,
    base_ref TEXT,
    base_commit TEXT,
    created_at INTEGER NOT NULL,
    archived_at INTEGER,
    removed_at INTEGER,
    install_status TEXT NOT NULL,
    install_log TEXT,
    ready INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX worktrees_project ON worktrees(project_root, removed_at);

  CREATE TABLE checkpoints (
    thread_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    ref TEXT NOT NULL,
    commit_id TEXT NOT NULL,
    tree TEXT NOT NULL,
    head_commit TEXT,
    label TEXT,
    files_changed INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    rolled_back_at INTEGER,
    PRIMARY KEY (thread_id, seq)
  );

  CREATE TABLE project_command_approvals (
    project_root TEXT NOT NULL,
    kind TEXT NOT NULL,
    command TEXT NOT NULL,
    command_hash TEXT NOT NULL,
    approved_at INTEGER NOT NULL,
    actor TEXT,
    PRIMARY KEY (project_root, kind, command_hash)
  );
  `,
  `
  -- 旧数据库没有创建时的实际基准分支和目录身份，不能用今天的 HEAD 推测这两项。
  ALTER TABLE worktrees ADD COLUMN merge_ref TEXT;
  ALTER TABLE worktrees ADD COLUMN checkout_key TEXT;
  `,
  `
  -- 仅保存新归档时适用的规则。旧记录没有本次归档的选择，不能推定为自动清理。
  CREATE TABLE worktree_retention (
    thread_id TEXT PRIMARY KEY,
    worktree_id TEXT NOT NULL,
    intent TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('autoOnMerge', 'keepDays')),
    days INTEGER NOT NULL CHECK (days BETWEEN 0 AND 365),
    eligible_at INTEGER NOT NULL,
    head TEXT NOT NULL
  );
  CREATE INDEX worktree_retention_due ON worktree_retention(eligible_at);
  CREATE TRIGGER worktree_retention_removed AFTER UPDATE OF removed_at ON worktrees
    WHEN NEW.removed_at IS NOT NULL
    BEGIN DELETE FROM worktree_retention WHERE worktree_id = NEW.id; END;
  `,
  `
  -- 仅用来判断旧安装是否仍在运行。旧记录没有进程信息，一律标明中断，等待用户处理。
  ALTER TABLE worktrees ADD COLUMN install_host_pid INTEGER;
  ALTER TABLE worktrees ADD COLUMN install_child_pid INTEGER;
  `,
  `
  ALTER TABLE checkpoints ADD COLUMN turn_id TEXT;
  CREATE TABLE pending_checkpoints (
    thread_id TEXT PRIMARY KEY,
    turn_id TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('completed', 'interrupted', 'error')),
    since INTEGER NOT NULL
  );
  `,
  `
  -- 新回滚备份可精确恢复暂存区。旧检查点仍按原规则让暂存区与其工作树对齐。
  ALTER TABLE checkpoints ADD COLUMN index_tree TEXT;
  CREATE TABLE checkpoint_positions (
    thread_id TEXT NOT NULL,
    slot TEXT NOT NULL,
    turn INTEGER NOT NULL,
    driver TEXT NOT NULL,
    instance_id TEXT,
    session_id TEXT NOT NULL,
    provider_turn_id TEXT NOT NULL,
    checkout TEXT NOT NULL,
    PRIMARY KEY (thread_id, slot)
  );
  `,
  `
  -- Git 与 SQLite 不能共同提交。恢复前保留操作与备份，文件核对成功后才写 after_state。
  CREATE TABLE checkpoint_restores (
    thread_id TEXT PRIMARY KEY,
    command_id TEXT NOT NULL UNIQUE,
    target INTEGER NOT NULL,
    backup INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    previous_id TEXT,
    before_state TEXT NOT NULL,
    after_state TEXT
  );
  `,
  `
  -- 备份时被忽略的本地路径可能在切换 .gitignore 后重新可见。只记录路径摘要，避免在撤回时删除它们。
  ALTER TABLE checkpoints ADD COLUMN ignored_paths TEXT;
  `,
  `
  -- 共享同一工作树的委派只保存成员身份。登记、安装、用量与清理仍归最初创建者。
  CREATE TABLE worktree_members (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id),
    worktree_id TEXT NOT NULL REFERENCES worktrees(id)
  );
  CREATE INDEX members_by_worktree ON worktree_members(worktree_id);
  `,
];
