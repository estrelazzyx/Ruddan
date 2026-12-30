import type { Db } from '../db.ts';
import type { TerminalEndReason, TerminalKind, TerminalRecord } from './types.ts';

// 只追加，不修改已经用过的条目。
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE terminal_sessions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('agent', 'user')),
    thread_id TEXT NOT NULL,
    pid INTEGER,
    cwd TEXT NOT NULL,
    command TEXT NOT NULL,
    cols INTEGER NOT NULL,
    rows INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    ended_at INTEGER,
    exit_code INTEGER,
    exit_signal INTEGER,
    end_reason TEXT
  );

  CREATE INDEX terminal_sessions_thread ON terminal_sessions(thread_id, kind, created_at);

  -- 一个线程同时最多一个活着的智能体终端。
  CREATE UNIQUE INDEX terminal_sessions_one_live_agent
    ON terminal_sessions(thread_id) WHERE kind = 'agent' AND ended_at IS NULL;
  `,
];

interface TerminalRow {
  id: string;
  kind: string;
  thread_id: string;
  pid: number | null;
  cwd: string;
  command: string;
  cols: number;
  rows: number;
  created_at: number;
  ended_at: number | null;
  exit_code: number | null;
  exit_signal: number | null;
  end_reason: string | null;
}

const COLUMNS = 'id, kind, thread_id, pid, cwd, command, cols, rows, created_at, ended_at, exit_code, exit_signal, end_reason';

/** 工作树清理只读在用目录，不触发终端初始化，也不加载命令或输出。 */
export function liveTerminalLocations(db: Db): { id: string; cwd: string }[] {
  const table = db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'terminal_sessions'").get();
  if (!table) return [];
  return db.raw.prepare('SELECT thread_id, cwd FROM terminal_sessions WHERE ended_at IS NULL').all()
    .map(row => ({ id: String(row.thread_id), cwd: String(row.cwd) }));
}

/** 终端会话的记录。智能体终端和用户终端分开读，数据库层面保证一个线程只有一个活着的智能体终端。 */
export class TerminalStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
    db.ensureSchema('terminal', MIGRATIONS);
  }

  /** 写入或更新一条记录。同一个 id 再次出现（比如智能体终端退出后又起了一个）就以新的为准。 */
  upsert(record: TerminalRecord): void {
    writeIn(this.db, () => {
      this.db
        .raw
        .prepare(
          `INSERT INTO terminal_sessions (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             created_at = excluded.created_at, pid = excluded.pid, cwd = excluded.cwd, command = excluded.command, cols = excluded.cols,
             rows = excluded.rows, ended_at = excluded.ended_at, exit_code = excluded.exit_code,
             exit_signal = excluded.exit_signal, end_reason = excluded.end_reason`,
        )
        .run(
          record.id,
          record.kind,
          record.threadId,
          record.pid,
          record.cwd,
          JSON.stringify(record.command),
          record.cols,
          record.rows,
          record.createdAt,
          record.endedAt,
          record.exitCode,
          record.exitSignal,
          record.endReason,
        );
    });
  }

  get(id: string): TerminalRecord | null {
    const row = this.db.raw.prepare(`SELECT ${COLUMNS} FROM terminal_sessions WHERE id = ?`).get(id) as TerminalRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  /** 一个线程的智能体终端：最新的那一条，可能已经结束。 */
  agentOf(threadId: string): TerminalRecord | null {
    const row = this.db
      .raw
      .prepare(`SELECT ${COLUMNS} FROM terminal_sessions WHERE thread_id = ? AND kind = 'agent' ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(threadId) as TerminalRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  /** 一个线程的用户终端，按创建先后。 */
  userTerminals(threadId: string): TerminalRecord[] {
    return this.rows(
      // 同一毫秒里开的几个终端按插入先后排，不靠随机的 id。
      `SELECT ${COLUMNS} FROM terminal_sessions WHERE thread_id = ? AND kind = 'user' ORDER BY created_at, rowid`,
      threadId,
    );
  }

  /** 还活着的会话，可以只看某一种。 */
  live(kind?: TerminalKind): TerminalRecord[] {
    return this.rows(
      kind === undefined
        ? `SELECT ${COLUMNS} FROM terminal_sessions WHERE ended_at IS NULL ORDER BY created_at, rowid`
        : `SELECT ${COLUMNS} FROM terminal_sessions WHERE ended_at IS NULL AND kind = ? ORDER BY created_at, rowid`,
      ...(kind === undefined ? [] : [kind]),
    );
  }

  remove(id: string): void {
    writeIn(this.db, () => {
      this.db.raw.prepare('DELETE FROM terminal_sessions WHERE id = ?').run(id);
    });
  }

  private rows(sql: string, ...params: (string | number | null)[]): TerminalRecord[] {
    // node:sqlite 返回的行是不带类型的对象，列名就是上面 SELECT 里写的那些。
    return (this.db.raw.prepare(sql).all(...params) as unknown as TerminalRow[]).map(toRecord);
  }
}

/** 领域模块的写操作：已经在事务里（编排器裁决命令时）就跟着它一起提交，否则自己开一个。 */
function writeIn<T>(db: Db, fn: () => T): T {
  return db.raw.isTransaction ? fn() : db.transaction(fn);
}

function toRecord(row: TerminalRow): TerminalRecord {
  const command: unknown = JSON.parse(row.command);
  const kind: TerminalKind = row.kind === 'agent' ? 'agent' : 'user';
  const endReason = row.end_reason;
  return {
    id: row.id,
    kind,
    threadId: row.thread_id,
    pid: row.pid,
    cwd: row.cwd,
    command: Array.isArray(command) ? command.filter((item): item is string => typeof item === 'string') : [],
    cols: row.cols,
    rows: row.rows,
    createdAt: row.created_at,
    endedAt: row.ended_at,
    exitCode: row.exit_code,
    exitSignal: row.exit_signal,
    endReason: endReason === 'exited' || endReason === 'lost' ? (endReason as TerminalEndReason) : null,
  };
}
