import { realpathSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { ProjectInfo } from '@marina/contracts';
import type { Db } from './db.ts';

const SCHEMA: readonly string[] = [
  `CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    root TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

interface ProjectRow {
  id: string;
  root: string;
  title: string;
  created_at: number;
  updated_at: number;
}

const toInfo = (row: ProjectRow): ProjectInfo => ({
  id: row.id,
  title: row.title,
  root: row.root,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** 目录的真实路径；不存在或不是目录时返回 null。符号链接与 /tmp 这类别名都归一掉。 */
function realDirectory(path: string): string | null {
  try {
    const real = realpathSync(path);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * 用户在本环境里打开过的项目（FR-THR-01）。项目的标识就是它根目录的真实路径，
 * 所以线程记录里只要存一个路径就能对上，不需要再做一次关联查询。
 */
export class Projects {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, deps: { now?: () => number } = {}) {
    this.db = db;
    this.now = deps.now ?? Date.now;
    db.ensureSchema('projects', SCHEMA);
  }

  list(): ProjectInfo[] {
    const rows = this.db.raw.prepare('SELECT * FROM projects ORDER BY updated_at DESC, id').all() as unknown as ProjectRow[];
    return rows.map(toInfo);
  }

  byRoot(root: string): ProjectInfo | null {
    const row = this.db.raw.prepare('SELECT * FROM projects WHERE id = ?').get(root) as ProjectRow | undefined;
    return row === undefined ? null : toInfo(row);
  }

  /** 目录的真实路径；不存在或不是目录时返回 null。只做归一，不登记。 */
  realPath(path: string): string | null {
    return realDirectory(path);
  }

  /**
   * 把一个已存在的目录登记为项目；已经登记过的只刷新时间。
   * 目录不存在时抛错，由调用方决定怎么回复。
   */
  open(path: string): ProjectInfo {
    const root = realDirectory(path);
    if (root === null) throw new Error(`不是已存在的目录：${path}`);
    const at = this.now();
    this.db.raw
      .prepare(
        `INSERT INTO projects (id, root, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run(root, root, basename(root) || root, at, at);
    return this.byRoot(root) as ProjectInfo;
  }
}
