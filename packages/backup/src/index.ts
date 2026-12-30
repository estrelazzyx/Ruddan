/**
 * Ruddan 的备份与导出（FR-ENV-06）。
 *
 * 一份备份包含三样东西：
 *   1. 数据库的一致性快照。服务端开着 WAL、别的连接正在写也没关系。
 *   2. 与表结构无关的导出：每张表一个 JSONL 文件，一行一条记录，带列名。
 *      这样按文档用任何通用工具都能读出全部线程的对话文本与元数据，不依赖 Ruddan 自身。
 *   3. 数据目录里其余的内容（附件等），原样带走。
 *
 * 只依赖 Node 内置模块。格式说明见上一级目录的 FORMAT.md；格式只能追加，不能改含义。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const BACKUP_FORMAT = 'marina-backup';
export const FORMAT_VERSION = 1;
export const DATABASE_FILE = 'marina.db';
const MANIFEST_FILE = 'manifest.json';
const ARCHIVE_SUFFIX = '.tar.gz';

/**
 * 数据目录里不进备份的东西：数据库的临时文件（`<库名>-wal`、`-shm`、`-journal`，是连字符）、
 * 运行时标记、日志。它们要么可重建，要么内容已在快照里。
 */
const TRANSIENT = /^(.*-(wal|shm|journal)|.*\.(pid|port|sock)|log|logs|run|tmp|cache)$/;

export interface BackupFile {
  /** 相对备份根目录的路径，总是用正斜杠。 */
  path: string;
  bytes: number;
  sha256: string;
}

export interface Manifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  createdAt: string;
  appVersion: string;
  sqliteVersion: string;
  /** 每张表在快照那一刻的行数。 */
  tables: Record<string, number>;
  files: BackupFile[];
  /** 数据目录里没有带走的顶层条目。 */
  excluded: string[];
}

export interface VerifyReport {
  ok: boolean;
  problems: string[];
  /** 连清单都读不出来时为 null。 */
  manifest: Manifest | null;
}

/** 所有失败都抛这个，`code` 供调用方区分处理。 */
export class BackupError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

// ---------- 备份 ----------

export interface CreateOptions {
  /** 服务端的数据目录。 */
  dataDir: string;
  /** 写到哪里：一个新目录，或者以 .tar.gz 结尾的新文件。 */
  out: string;
  /** 记进清单的应用版本。 */
  appVersion?: string;
}

export function createBackup(options: CreateOptions): { out: string; manifest: Manifest } {
  const dataDir = resolve(options.dataDir);
  const database = join(dataDir, DATABASE_FILE);
  if (!existsSync(database)) {
    throw new BackupError('no-database', `${dataDir} 里没有 ${DATABASE_FILE}，这不是一个数据目录。`);
  }
  const staging = mkdtempSync(join(tmpdir(), 'marina-backup-'));
  try {
    const root = join(staging, 'backup');
    mkdirSync(root, { mode: 0o700 });
    mkdirSync(join(root, 'database'), { recursive: true });
    const snapshot = join(root, 'database', DATABASE_FILE);

    // 一、一致的快照。VACUUM INTO 看到的是它开始那一刻已经提交的状态，之后写入的不影响这一份。
    // 服务端可能正在提交事务，那一刻会返回“忙”，所以先让它愿意等一会儿。
    const source = new DatabaseSync(database);
    try {
      source.exec('PRAGMA busy_timeout = 5000');
      source.exec(`VACUUM INTO ${sqlString(snapshot)}`);
    } finally {
      source.close();
    }
    chmodSync(snapshot, 0o600);
    assertIntegrity(snapshot);

    // 二、与表结构无关的导出。
    const tables = exportTables(snapshot, join(root, 'export'));

    // 三、其余内容原样带走。符号链接不带走：它可能指向数据目录之外，恢复时会被写穿。
    const excluded: string[] = [DATABASE_FILE];
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      if (entry.name === DATABASE_FILE) continue;
      if (TRANSIENT.test(entry.name)) {
        excluded.push(entry.name);
        continue;
      }
      if (entry.isSymbolicLink()) {
        excluded.push(`${entry.name}（符号链接）`);
        continue;
      }
      cpSync(join(dataDir, entry.name), join(root, 'files', entry.name), {
        recursive: true,
        dereference: false,
        filter: (path) => !lstatSafe(path)?.isSymbolicLink(),
      });
    }

    // 四、清单。
    const manifest: Manifest = {
      format: BACKUP_FORMAT,
      formatVersion: FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      appVersion: options.appVersion ?? 'unknown',
      sqliteVersion: sqliteVersion(snapshot),
      tables,
      files: listFiles(root).map((path) => ({ path, ...describeFile(join(root, path)) })),
      excluded,
    };
    writeFileSync(join(root, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

    // 五、落到目标位置。
    const out = resolve(options.out);
    if (existsSync(out)) {
      throw new BackupError('exists', `${out} 已经存在。换一个名字，或者先把它移走。`);
    }
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    // 先独占目标，避免并发写入覆盖另一份备份。压缩包从第一个字节起即仅对本人开放。
    if (out.endsWith(ARCHIVE_SUFFIX)) {
      const fd = openSync(out, 'wx', 0o600);
      try {
        run('tar', ['-czf', '-', '-C', root, '.'], fd);
      } catch (error) {
        rmSync(out, { force: true });
        throw error;
      } finally { closeSync(fd); }
    } else {
      mkdirSync(out, { mode: 0o700 });
      try {
        for (const name of readdirSync(root)) {
          cpSync(join(root, name), join(out, name), { recursive: true, force: false, errorOnExist: true });
        }
      } catch (error) {
        rmSync(out, { recursive: true, force: true });
        throw error;
      }
    }
    return { out, manifest };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** 把一张 SQLite 表逐行写成 JSONL。与表结构无关：表和列都从数据库里现读。 */
export function exportTables(database: string, outDir: string): Record<string, number> {
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(database, { readOnly: true });
  const counts: Record<string, number> = {};
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[];
    for (const { name } of tables) {
      const statement = db.prepare(`SELECT * FROM ${sqlIdentifier(name)}`);
      // 用 BigInt 读是为了不丢超出安全整数范围的值；在安全范围内的仍然写成 JSON 数字。
      statement.setReadBigInts(true);
      const fd = openSync(join(outDir, `${exportName(name)}.jsonl`), 'w', 0o600);
      try {
        // 按行读取，并把写入合并成小批。保留原有 JSONL 字节格式，不在内存中保留整张表。
        let batch = '', count = 0;
        for (const record of statement.iterate()) {
          batch += JSON.stringify(record, jsonReplacer) + '\n';
          count++;
          if (batch.length >= 64 * 1024) {
            writeFileSync(fd, batch);
            batch = '';
          }
        }
        if (batch) writeFileSync(fd, batch);
        counts[name] = count;
      } finally { closeSync(fd); }
    }
  } finally {
    db.close();
  }
  return counts;
}

// ---------- 校验 ----------

export function verifyBackup(backup: string): VerifyReport {
  return withBackupDir(backup, (root) => {
    const manifestPath = join(root, MANIFEST_FILE);
    if (!existsSync(manifestPath)) {
      return { ok: false, problems: [`缺 ${MANIFEST_FILE}：这不是一份 Ruddan 的备份。`], manifest: null };
    }
    const problems: string[] = [];
    let manifest: Manifest;
    try {
      manifest = readManifest(manifestPath);
    } catch (error) {
      return { ok: false, problems: [error instanceof Error ? error.message : String(error)], manifest: null };
    }
    if (manifest.formatVersion > FORMAT_VERSION) {
      problems.push(`备份的格式版本是 ${manifest.formatVersion}，这个版本的工具只认到 ${FORMAT_VERSION}。请先升级 Ruddan。`);
    }
    const snapshot = 'database/' + DATABASE_FILE;
    if (manifest.files.filter(file => file.path === snapshot).length !== 1) {
      problems.push(`${snapshot} 必须在清单中出现一次。`);
    }
    for (const file of manifest.files) {
      const full = join(root, file.path);
      if (!isInside(root, full)) {
        problems.push(`${file.path} 指向备份之外，拒绝读取。`);
        continue;
      }
      if (!existsSync(full) || !lstatSync(full).isFile()) {
        problems.push(`缺文件，或者它不是普通文件：${file.path}`);
        continue;
      }
      const actual = describeFile(full);
      if (actual.bytes !== file.bytes) problems.push(`${file.path} 的大小不符`);
      if (actual.sha256 !== file.sha256) problems.push(`${file.path} 的内容校验不符`);
    }
    const database = join(root, 'database', DATABASE_FILE);
    if (existsSync(database) && !problems.some((problem) => problem.startsWith(`database/${DATABASE_FILE}`))) {
      try {
        assertIntegrity(database);
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }
    return { ok: problems.length === 0, problems, manifest };
  });
}

// ---------- 恢复 ----------

export interface RestoreOptions {
  backup: string;
  /** 恢复到哪个数据目录。里面已有的内容会先整体挪到一旁保留，绝不直接删除。 */
  dataDir: string;
  /** 服务端是否在运行。在运行时恢复会得到错乱的数据，所以必须先停。默认按数据库是否被占用判断。 */
  isRunning?: () => boolean;
}

function verifiedManifest(root: string): Manifest {
  const report = verifyBackup(root);
  if (report.manifest && report.manifest.formatVersion > FORMAT_VERSION) {
    throw new BackupError('newer-format', `这份备份的格式版本（${report.manifest.formatVersion}）比当前工具认的（${FORMAT_VERSION}）新，拒绝恢复。请先升级 Ruddan。`);
  }
  if (!report.ok) {
    throw new BackupError('corrupt', `备份校验没有通过，已中止，没有改动任何数据：\n- ${report.problems.join('\n- ')}`);
  }
  return report.manifest as Manifest;
}

/** 目录和压缩备份都从已校验的数据库重新生成 JSONL。 */
export function exportBackup(backup: string, out: string): Record<string, number> {
  return withBackupDir(backup, root => {
    verifiedManifest(root);
    return exportTables(join(root, 'database', DATABASE_FILE), resolve(out));
  });
}

export function restoreBackup(options: RestoreOptions): { restoredTo: string; keptOldDataAt: string } {
  return withBackupDir(options.backup, (root) => {
    const manifest = verifiedManifest(root);
    const dataDir = resolve(options.dataDir);
    const isRunning = options.isRunning ?? (() => databaseIsInUse(join(dataDir, DATABASE_FILE)));
    const requireStopped = () => {
      if (isRunning()) throw new BackupError('running', '服务端正在运行。请先执行 ruddan stop，再恢复。');
    };
    requireStopped();
    // 在目标的同一文件系统上准备新目录。复制、校验期间保留原目录及其中的备份。
    const parent = dirname(dataDir);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const staged = mkdtempSync(join(parent, '.marina-restore-'));
    try {
      for (const file of manifest.files) {
        const target = restoreTarget(staged, file.path);
        if (!target) continue;
        mkdirSync(dirname(target), { recursive: true });
        cpSync(join(root, file.path), target);
        if (describeFile(target).sha256 !== file.sha256) {
          throw new BackupError('restore-mismatch', `恢复出来的 ${file.path} 与清单对不上。`);
        }
      }
      assertIntegrity(join(staged, DATABASE_FILE));
      requireStopped();
      const hadOld = existsSync(dataDir);
      const kept = `${dataDir}.before-restore-${fileTimestamp()}`;
      if (hadOld) renameSync(dataDir, kept);
      try {
        renameSync(staged, dataDir);
      } catch (error) {
        if (hadOld) renameSync(kept, dataDir);
        throw error;
      }
      return { restoredTo: dataDir, keptOldDataAt: hadOld ? kept : '' };
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
  });
}

/**
 * 备份里的文件恢复到数据目录后的位置；不恢复的返回空字符串。
 * 导出（export/）和清单是派生物，不恢复。
 */
function restoreTarget(dataDir: string, path: string): string {
  const [head, ...rest] = path.split('/');
  if (head === 'database') {
    const name = rest.join('/');
    return name === DATABASE_FILE ? join(dataDir, DATABASE_FILE) : '';
  }
  if (head !== 'files' || rest.length === 0) return '';
  const target = join(dataDir, ...rest);
  return isInside(dataDir, target) ? target : '';
}

// ---------- 内部工具 ----------

function assertIntegrity(database: string): void {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string } | undefined;
    if (row?.integrity_check !== 'ok') {
      throw new BackupError('corrupt', `数据库完整性检查没有通过：${row?.integrity_check ?? '没有结果'}`);
    }
  } finally {
    db.close();
  }
}

function sqliteVersion(database: string): string {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return String((db.prepare('SELECT sqlite_version() AS version').get() as { version: string }).version);
  } finally {
    db.close();
  }
}

/** 数据库此刻是否正被别的连接占用。空闲且没开事务的连接查不出来，所以它只是兜底；启动器恢复前会先停服务端。 */
function databaseIsInUse(database: string): boolean {
  if (!existsSync(database)) return false;
  const db = new DatabaseSync(database);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('BEGIN EXCLUSIVE');
    db.exec('COMMIT');
    return false;
  } catch {
    return true;
  } finally {
    db.close();
  }
}

function readManifest(file: string): Manifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new BackupError('not-a-backup', `${MANIFEST_FILE} 不是合法的 JSON。`);
  }
  const manifest = parsed as Partial<Manifest>;
  if (manifest?.format !== BACKUP_FORMAT || typeof manifest.formatVersion !== 'number' || !Array.isArray(manifest.files) ||
      !manifest.files.every(file => file && typeof file.path === 'string' && typeof file.sha256 === 'string' &&
        Number.isSafeInteger(file.bytes) && file.bytes >= 0)) {
    throw new BackupError('not-a-backup', `${MANIFEST_FILE} 不是 Ruddan 备份的清单。`);
  }
  return manifest as Manifest;
}

/** 备份可以是一个目录，也可以是 .tar.gz。压缩包先解到临时目录，用完就删。 */
function withBackupDir<T>(backup: string, body: (root: string) => T): T {
  const path = resolve(backup);
  if (!existsSync(path)) throw new BackupError('missing', `找不到备份：${path}`);
  if (!path.endsWith(ARCHIVE_SUFFIX)) {
    if (!statSync(path).isDirectory()) throw new BackupError('not-a-backup', `${path} 既不是目录，也不是 ${ARCHIVE_SUFFIX}。`);
    return body(path);
  }
  const staging = mkdtempSync(join(tmpdir(), 'marina-restore-'));
  try {
    run('tar', ['-xzf', path, '-C', staging]);
    return body(staging);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function run(command: string, args: string[], out?: number): void {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', out ?? 'pipe', 'pipe'] });
  if (result.error) throw new BackupError('tool-missing', `需要系统里的 ${command} 命令，但没有找到。`);
  if (result.status !== 0) throw new BackupError('tool-failed', `${command} 没有成功：${(result.stderr || '').trim()}`);
}

function describeFile(file: string): { bytes: number; sha256: string } {
  const fd = openSync(file, 'r');
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    for (;;) {
      const length = readSync(fd, chunk);
      if (!length) return { bytes, sha256: hash.digest('hex') };
      hash.update(chunk.subarray(0, length));
      bytes += length;
    }
  } finally { closeSync(fd); }
}

/** 列出目录下所有普通文件，路径相对且用正斜杠；不含符号链接。 */
function listFiles(root: string, current = root): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) found.push(...listFiles(root, full));
    else if (entry.isFile() && full !== join(root, MANIFEST_FILE)) found.push(relative(root, full).split('\\').join('/'));
  }
  return found.sort();
}

function lstatSafe(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** `target` 是否真的在 `base` 里面（不允许 `..`，也不允许绝对路径）。 */
function isInside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function sqlIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/** 导出文件名只用安全字符；名字被改写过的表带一段原名哈希，避免两个表撞名。 */
function exportName(table: string): string {
  const safe = table.replaceAll(/[^A-Za-z0-9._-]/g, '_');
  if (safe === table) return table;
  return `${safe}-${createHash('sha256').update(table).digest('hex').slice(0, 8)}`;
}

function fileTimestamp(): string {
  return new Date().toISOString().replaceAll(/[:.]/g, '-');
}

/** JSON 不认 BigInt 和二进制：安全范围内的整数照旧写成数字，更大的写成带标记的字符串，二进制写成 base64。 */
function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : { $int: value.toString() };
  }
  if (value instanceof Uint8Array) return { $blob: Buffer.from(value).toString('base64') };
  return value;
}
