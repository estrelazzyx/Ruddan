/**
 * 项目配置 marina.json（FR-WS-08、FR-WS-11）。
 * 配置来自项目目录，一律当作不可信输入：逐字段校验，命令只接受参数数组，不经过 shell。
 * 来自项目的命令只有在人批准了它的确切文本之后才会执行，而且每次执行前重新校验。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import type { Db } from '../db.ts';
import { writeIn } from './db-util.ts';
import { canonicalProjectRoot } from './project-root.ts';

/** marina.json 的体积上限。 */
const MAX_BYTES = 64 * 1024;
const LIMITS = { args: 32, arg: 4096, list: 64, path: 1024, dir: 4096, prefix: 64, ref: 256 } as const;
/** Orca 给复制设的初值（每个新工作树 5 万个条目、2 GiB），作为默认预算。 */
export const DEFAULT_BUDGET: Readonly<{ maxEntries: number; maxBytes: number }> = Object.freeze({
  maxEntries: 50_000,
  maxBytes: 2 * 1024 ** 3,
});
const CEILING = { maxEntries: 1_000_000, maxBytes: 100 * 1024 ** 3 } as const;

export const CONFIG_FILENAME = 'marina.json';

export type WorktreeSetup = 'link' | 'copy' | 'none';
/** 项目可以声明、但必须经人批准才能执行的命令。 */
export type ProjectCommandKind = 'install' | 'verify';

export interface ProjectConfig {
  projectRoot: string;
  /** 配置来自哪个文件、内容的哈希。没有 marina.json 时两者都是 null。 */
  source: { path: string | null; sha256: string | null };
  /** 新工作树创建后要执行的安装命令（FR-WS-11）。 */
  install: string[] | null;
  /** 回合结束后的验证命令（FR-REV-05）。 */
  verify: string[] | null;
  worktree: {
    /** 工作树的存放位置，绝对路径（FR-WS-02）。 */
    dir: string;
    /** 新分支的前缀（FR-WS-01）。 */
    branchPrefix: string;
    /** 新工作树的起点。null 表示当前 HEAD。 */
    from: string | null;
    /** 共享目录怎么带进新工作树。 */
    setup: WorktreeSetup;
    /** 可重建、可在工作树之间共享的目录，相对项目根。 */
    shared: string[];
    /** 要复制进新工作树的被忽略文件，相对项目根。 */
    copyIgnored: string[];
    /** 复制的预算：条目数与字节数。 */
    budget: { maxEntries: number; maxBytes: number };
  };
  /** 不影响使用、但应该让人知道的事。 */
  warnings: string[];
}

export type ConfigResult = { ok: true; config: ProjectConfig } | { ok: false; errors: string[] };

type UnknownRecord = Record<string, unknown>;

const isObject = (value: unknown): value is UnknownRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** child 是否在 ancestor 里面（或就是它）。只比较路径，不访问磁盘。 */
function contains(ancestor: string, child: string): boolean {
  const rel = relative(resolve(ancestor), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** git 引用名或提交号允许的写法；开头的连字符一律不行，免得被当成选项。 */
function isRefLike(value: string, max: number): boolean {
  return (
    value.length > 0 &&
    value.length <= max &&
    !value.startsWith('-') &&
    !value.endsWith('/') &&
    !value.endsWith('.') &&
    !value.endsWith('.lock') &&
    !value.includes('..') &&
    !value.includes('@{') &&
    !value.includes('//') &&
    !/[\s~^:?*\[\\\x00-\x1f\x7f]/.test(value)
  );
}

function reportUnknown(object: UnknownRecord, allowed: readonly string[], where: string, errors: string[]): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) errors.push(`${where} 有不认识的字段“${key}”`);
  }
}

function parseCommand(value: unknown, where: string, errors: string[]): string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > LIMITS.args) {
    errors.push(`${where} 必须是 1 到 ${LIMITS.args} 个字符串的数组（参数数组，不经过 shell）`);
    return null;
  }
  const command: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > LIMITS.arg || item.includes('\0')) {
      errors.push(`${where} 的每一项都必须是 1 到 ${LIMITS.arg} 个字符的字符串`);
      return null;
    }
    command.push(item);
  }
  if ((command[0] ?? '').startsWith('-')) {
    errors.push(`${where} 的第一项是要运行的程序，不能以连字符开头`);
    return null;
  }
  return command;
}

/** 规范的相对路径：不是绝对路径，没有空的一段，没有 `.` 和 `..`，不指向仓库内部。 */
function parseRelativePath(value: unknown, where: string, errors: string[]): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > LIMITS.path || value.includes('\0') || value.includes('\\')) {
    errors.push(`${where} 必须是不超过 ${LIMITS.path} 个字符的相对路径`);
    return null;
  }
  const parts = value.split('/');
  if (isAbsolute(value) || parts.some((part) => part === '' || part === '.' || part === '..')) {
    errors.push(`${where} 必须是规范的相对路径，不能是绝对路径，也不能含“..”或空的一段：${value}`);
    return null;
  }
  if (parts[0] === '.git') {
    errors.push(`${where} 不能指向仓库内部目录 .git`);
    return null;
  }
  return parts.join('/');
}

function parseList(value: unknown, where: string, errors: string[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > LIMITS.list) {
    errors.push(`${where} 必须是不超过 ${LIMITS.list} 项的数组`);
    return [];
  }
  const out: string[] = [];
  for (const item of value) {
    const path = parseRelativePath(item, `${where} 的每一项`, errors);
    if (path !== null) out.push(path);
  }
  return out;
}

function parseBudget(value: unknown, errors: string[]): ProjectConfig['worktree']['budget'] | null {
  if (value === undefined) return null;
  if (!isObject(value)) {
    errors.push('worktree.budget 必须是一个对象');
    return null;
  }
  reportUnknown(value, ['maxEntries', 'maxBytes'], 'worktree.budget', errors);
  const budget = { ...DEFAULT_BUDGET };
  const entries = value.maxEntries;
  if (entries !== undefined) {
    if (typeof entries !== 'number' || !Number.isInteger(entries) || entries <= 0 || entries > CEILING.maxEntries) {
      errors.push(`worktree.budget.maxEntries 必须是 1 到 ${CEILING.maxEntries} 的整数`);
    } else {
      budget.maxEntries = entries;
    }
  }
  const bytes = value.maxBytes;
  if (bytes !== undefined) {
    if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes <= 0 || bytes > CEILING.maxBytes) {
      errors.push(`worktree.budget.maxBytes 必须是 1 到 ${CEILING.maxBytes} 的整数`);
    } else {
      budget.maxBytes = bytes;
    }
  }
  return budget;
}

/** 没有 marina.json 时的配置：工作树放在项目的同级目录，其余都不做。 */
export function defaultConfig(projectRoot: string): ProjectConfig {
  return {
    projectRoot,
    source: { path: null, sha256: null },
    install: null,
    verify: null,
    worktree: {
      dir: resolve(projectRoot, '..', `.${basename(projectRoot) || 'project'}-worktrees`),
      branchPrefix: 'marina/',
      from: null,
      setup: 'link',
      shared: [],
      copyIgnored: [],
      budget: { ...DEFAULT_BUDGET },
    },
    warnings: [],
  };
}

/** 解析 marina.json 的内容。把能发现的问题一次列全，不是遇到第一个就停。 */
export function parseProjectConfig(
  projectRoot: string,
  text: string,
  source: { path: string; sha256: string },
): ConfigResult {
  const errors: string[] = [];
  const config = defaultConfig(projectRoot);
  config.source = source;

  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (error) {
    return { ok: false, errors: [`${CONFIG_FILENAME} 不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`] };
  }
  if (!isObject(root)) return { ok: false, errors: [`${CONFIG_FILENAME} 必须是一个对象`] };

  reportUnknown(root, ['install', 'verify', 'worktree'], CONFIG_FILENAME, errors);
  config.install = parseCommand(root.install, 'install', errors);
  config.verify = parseCommand(root.verify, 'verify', errors);

  const worktree = root.worktree;
  if (worktree !== undefined) {
    if (!isObject(worktree)) {
      errors.push('worktree 必须是一个对象');
    } else {
      reportUnknown(worktree, ['dir', 'branchPrefix', 'from', 'setup', 'shared', 'copyIgnored', 'budget'], 'worktree', errors);

      if (worktree.dir !== undefined) {
        const dir = worktree.dir;
        if (typeof dir !== 'string' || dir.length === 0 || dir.length > LIMITS.dir || dir.includes('\0')) {
          errors.push('worktree.dir 不合法');
        } else {
          const target = resolve(projectRoot, dir);
          if (contains(target, projectRoot)) {
            errors.push(`worktree.dir 不能是项目目录本身或它的上级：${dir}`);
          } else {
            config.worktree.dir = target;
            if (contains(projectRoot, target)) {
              config.warnings.push(
                '工作树放在项目目录里面。建议把这个目录写进 .git/info/exclude，否则 git status 会把它当成未跟踪的文件。',
              );
            }
          }
        }
      }

      if (worktree.branchPrefix !== undefined) {
        // 结尾的斜杠可有可无，校验的是斜杠前面那一段。
        const raw = worktree.branchPrefix;
        const base = typeof raw === 'string' && raw.endsWith('/') ? raw.slice(0, -1) : raw;
        if (typeof base !== 'string' || !isRefLike(base, LIMITS.prefix)) {
          errors.push('worktree.branchPrefix 不合法：只能用字母、数字、斜杠、点、下划线和连字符');
        } else {
          config.worktree.branchPrefix = `${base}/`;
        }
      }

      if (worktree.from !== undefined) {
        if (typeof worktree.from !== 'string' || !isRefLike(worktree.from, LIMITS.ref)) {
          errors.push(`worktree.from 必须是不超过 ${LIMITS.ref} 个字符的分支名、标签或提交号`);
        } else {
          config.worktree.from = worktree.from;
        }
      }

      if (worktree.setup !== undefined) {
        if (worktree.setup !== 'link' && worktree.setup !== 'copy' && worktree.setup !== 'none') {
          errors.push('worktree.setup 只能是 link、copy 或 none');
        } else {
          config.worktree.setup = worktree.setup;
        }
      }

      config.worktree.shared = parseList(worktree.shared, 'worktree.shared', errors);
      config.worktree.copyIgnored = parseList(worktree.copyIgnored, 'worktree.copyIgnored', errors);

      const budget = parseBudget(worktree.budget, errors);
      if (budget !== null) config.worktree.budget = budget;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, config };
}

/** 读取项目根的 marina.json。没有这个文件时返回默认配置；文件有问题时不猜测，如实报错。 */
export function loadProjectConfig(projectRoot: string): ConfigResult {
  const file = resolve(projectRoot, CONFIG_FILENAME);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, config: defaultConfig(projectRoot) };
    return { ok: false, errors: [`读不了 ${file}：${error instanceof Error ? error.message : String(error)}`] };
  }
  if (Buffer.byteLength(text) > MAX_BYTES) return { ok: false, errors: [`${CONFIG_FILENAME} 超过 ${MAX_BYTES} 字节`] };
  return parseProjectConfig(projectRoot, text, { path: file, sha256: sha256(text) });
}

// ---------- 项目命令的批准 ----------

/** 被批准的是命令的确切文本。差一个字符就是另一条命令，要重新批准。 */
export function projectCommandText(kind: ProjectCommandKind, command: readonly string[]): string {
  return JSON.stringify([kind, ...command]);
}

export type ApprovalStatus = { approved: true; approvedAt: number; actor: string | null } | { approved: false };

export interface ApprovalRecord {
  kind: ProjectCommandKind;
  command: string[];
  approvedAt: number;
  actor: string | null;
}

interface ApprovalRow {
  kind: string;
  command: string;
  approved_at: number;
  actor: string | null;
}

function toRecord(row: ApprovalRow): ApprovalRecord {
  const [kind, ...command] = JSON.parse(row.command) as [ProjectCommandKind, ...string[]];
  return { kind, command, approvedAt: row.approved_at, actor: row.actor };
}

/** 记下“人批准了这条命令的确切文本”。同一个项目、同一种用途、同一段文本只保留最新一次批准。 */
export function approveProjectCommand(
  db: Db,
  input: { projectRoot: string; kind: ProjectCommandKind; command: readonly string[]; at: number; actor: string | null },
): void {
  const text = projectCommandText(input.kind, input.command);
  // 按项目的规范路径存：同一个目录的另一种写法（链接、尾斜杠）之后来查，查得到。
  const projectRoot = canonicalProjectRoot(input.projectRoot);
  writeIn(db, () => {
    db.raw
      .prepare(
        `INSERT INTO project_command_approvals (project_root, kind, command, command_hash, approved_at, actor)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_root, kind, command_hash)
         DO UPDATE SET approved_at = excluded.approved_at, actor = excluded.actor`,
      )
      .run(projectRoot, input.kind, text, sha256(text), input.at, input.actor);
  });
}

/** 这条命令现在算不算已批准。哈希相同还不够，文本也要逐字相同。 */
export function projectCommandApproval(
  db: Db,
  input: { projectRoot: string; kind: ProjectCommandKind; command: readonly string[] },
): ApprovalStatus {
  const text = projectCommandText(input.kind, input.command);
  const row = db.raw
    .prepare(
      'SELECT kind, command, approved_at, actor FROM project_command_approvals WHERE project_root = ? AND kind = ? AND command_hash = ?',
    )
    .get(canonicalProjectRoot(input.projectRoot), input.kind, sha256(text)) as ApprovalRow | undefined;
  if (row === undefined || row.command !== text) return { approved: false };
  return { approved: true, approvedAt: row.approved_at, actor: row.actor };
}

/** 这个项目已批准的命令。 */
export function listProjectCommandApprovals(db: Db, projectRoot: string): ApprovalRecord[] {
  const rows = db.raw
    .prepare('SELECT kind, command, approved_at, actor FROM project_command_approvals WHERE project_root = ? ORDER BY approved_at')
    .all(canonicalProjectRoot(projectRoot)) as unknown as ApprovalRow[];
  return rows.map(toRecord);
}

/** 只撤回界面里核对过的这一条，包括参数的顺序和边界。 */
export function revokeProjectCommand(db: Db, input: { projectRoot: string; kind: ProjectCommandKind; command: readonly string[] }): boolean {
  const text = projectCommandText(input.kind, input.command);
  return writeIn(db, () => db.raw
    .prepare('DELETE FROM project_command_approvals WHERE project_root = ? AND kind = ? AND command_hash = ? AND command = ?')
    .run(canonicalProjectRoot(input.projectRoot), input.kind, sha256(text), text).changes === 1);
}

/** 撤回批准。不指定 kind 时撤回这个项目的全部批准。 */
export function revokeProjectCommandApprovals(db: Db, projectRoot: string, kind?: ProjectCommandKind): number {
  const root = canonicalProjectRoot(projectRoot);
  return writeIn(db, () => {
    const result =
      kind === undefined
        ? db.raw.prepare('DELETE FROM project_command_approvals WHERE project_root = ?').run(root)
        : db.raw
            .prepare('DELETE FROM project_command_approvals WHERE project_root = ? AND kind = ?')
            .run(root, kind);
    return Number(result.changes);
  });
}
