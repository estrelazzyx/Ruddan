import { findOnPath, isExecutableFile } from '../discover.ts';
import type { Db } from '../db.ts';

/**
 * 逐个覆盖智能体程序的路径（FR-INS-08）。
 * 用户在设置里给某个程序名指定路径后，就优先用它；没指定的照旧先看服务进程的 PATH，再看登录 shell 的 PATH。
 */

// 只追加，不改已经发布过的条目。
const SCHEMA: readonly string[] = [
  `CREATE TABLE provider_binary_overrides (
    binary TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

export interface BinaryOverride {
  binary: string;
  path: string;
  updatedAt: number;
}

export type BinaryResolution =
  | { status: 'found'; path: string; source: 'override' | 'servicePath' | 'shellPath' }
  /** 用户指定的路径不是可执行文件。不悄悄换回 PATH 里找到的那个，如实报告，并带上本来会找到的那个。 */
  | { status: 'overrideInvalid'; override: string; fallback: { path: string; source: 'servicePath' | 'shellPath' } | null }
  /** 在用户登录 shell 的 PATH 里找得到，但不在服务进程的 PATH 里。 */
  | { status: 'notOnServicePath'; path: string }
  | { status: 'notInstalled' };

export interface ResolveOptions {
  /** 程序名 → 用户指定的路径。 */
  overrides?: ReadonlyMap<string, string>;
  servicePath?: string;
  /** 取不到登录 shell 的 PATH 时传 null。 */
  shellPath?: string | null;
}

function searchPaths(
  binary: string,
  servicePath: string | undefined,
  shellPath: string | null | undefined,
): { path: string; source: 'servicePath' | 'shellPath' } | null {
  const onServicePath = findOnPath(binary, servicePath);
  if (onServicePath !== null) return { path: onServicePath, source: 'servicePath' };
  const onShellPath = shellPath === null || shellPath === undefined ? null : findOnPath(binary, shellPath);
  if (onShellPath !== null) return { path: onShellPath, source: 'shellPath' };
  return null;
}

/** 找出一个智能体程序，并说明它是从哪里找到的。只做存在性检查，不运行它。 */
export function resolveBinary(binary: string, options: ResolveOptions = {}): BinaryResolution {
  const override = options.overrides?.get(binary);
  if (override !== undefined) {
    if (isExecutableFile(override)) return { status: 'found', path: override, source: 'override' };
    const found = searchPaths(binary, options.servicePath, options.shellPath);
    return { status: 'overrideInvalid', override, fallback: found };
  }
  const found = searchPaths(binary, options.servicePath, options.shellPath);
  if (found === null) return { status: 'notInstalled' };
  if (found.source === 'shellPath') return { status: 'notOnServicePath', path: found.path };
  return { status: 'found', path: found.path, source: 'servicePath' };
}

interface OverrideRow {
  binary: string;
  path: string;
  updated_at: number;
}

/** 用户的路径覆盖。设置里逐个程序填写。 */
export class BinaryOverrides {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(deps: { db: Db; now?: () => number }) {
    this.db = deps.db;
    this.now = deps.now ?? Date.now;
    this.db.ensureSchema('providers.overrides', SCHEMA);
  }

  get(binary: string): string | null {
    const row = this.db.raw.prepare('SELECT path FROM provider_binary_overrides WHERE binary = ?').get(binary) as
      | { path: string }
      | undefined;
    return row === undefined ? null : row.path;
  }

  list(): BinaryOverride[] {
    const rows = this.db.raw
      .prepare('SELECT binary, path, updated_at FROM provider_binary_overrides ORDER BY binary')
      .all() as unknown as OverrideRow[];
    return rows.map((row) => ({ binary: row.binary, path: row.path, updatedAt: row.updated_at }));
  }

  /** 整张表，交给 resolveBinary 用。 */
  asMap(): Map<string, string> {
    return new Map(this.list().map((entry) => [entry.binary, entry.path]));
  }

  set(binary: string, path: string): void {
    this.db.raw
      .prepare(
        'INSERT INTO provider_binary_overrides (binary, path, updated_at) VALUES (?, ?, ?) ON CONFLICT(binary) DO UPDATE SET path = excluded.path, updated_at = excluded.updated_at',
      )
      .run(binary, path, this.now());
  }

  clear(binary: string): boolean {
    return this.db.raw.prepare('DELETE FROM provider_binary_overrides WHERE binary = ?').run(binary).changes > 0;
  }
}
