/**
 * FR-USE-01/02/03 由授权层传入主目录与可撤销信号，仅在白名单内读取历史 JSONL。
 * 不查询环境变量、不启动提供方、不缓存原文。异常只累计次数，避免在错误里暴露文件名。
 */
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, opendir, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { claudeHistory, codexHistory, UUID } from './history-events.ts';

export interface HistoryUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  at: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite1hTokens?: number;
  sessionId?: string;
}

export interface HistoryOptions {
  home: string;
  provider: 'codex' | 'claude';
  since: number;
  until: number;
  signal: AbortSignal;
}

export interface HistoryResult {
  records: HistoryUsage[];
  truncated: boolean;
  /** 无法读取的候选、拒绝的链接和损坏的用量行。与历史无关的文件不计入。 */
  skipped: number;
  files: number;
  missing: boolean;
}

// 所有限额按一次授权扫描计算。大行可以直接越过，后面的正常用量仍可读取。
const MAX_ENTRIES = 20_000;
const MAX_FILES = 2_048;
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_LINE = 1024 * 1024;
const MAX_LINES = 500_000;
const MAX_RECORDS = 50_000;
const CHUNK = 64 * 1024;
const DATE_DIRS = [/^\d{4}$/, /^(?:0[1-9]|1[0-2])$/, /^(?:0[1-9]|[12]\d|3[01])$/];
const PROJECT_DIR = /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,254}$/u;
const ROLLOUT = /^rollout-\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3])-[0-5]\d-[0-5]\d-([a-f0-9-]{36})\.jsonl$/i;

// 历史格式、允许访问的目录层级和文件名一起注册，调用方不能自选路径或解析器。
const formats = {
  codex: { base: '.codex', root: 'sessions', dirs: DATE_DIRS, allowRoot: true, name: ROLLOUT, parser: codexHistory },
  claude: { base: '.claude', root: 'projects', dirs: [PROJECT_DIR], allowRoot: false,
    name: /^([a-f0-9-]{36})\.jsonl$/i, parser: claudeHistory },
} as const;
export function historyProvider(value: unknown): value is HistoryOptions['provider'] {
  return typeof value === 'string' && Object.hasOwn(formats, value);
}

function check(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('已停止读取用量历史', 'AbortError');
}

interface Candidate {
  path: string;
  id: string;
  stat: BigIntStats;
}

async function directory(path: string) {
  return (await lstat(path)).isDirectory() && await realpath(path) === path;
}

async function discover(options: HistoryOptions, result: HistoryResult) {
  const { home, provider, signal } = options;
  const format = formats[provider];
  const { dirs } = format;
  const candidates: Candidate[] = [];
  let entries = 0;

  async function visit(dir: string, depth: number): Promise<void> {
    check(signal);
    if (!await directory(dir)) { result.skipped++; return; }
    check(signal);
    for await (const entry of await opendir(dir)) {
      check(signal);
      if (++entries > MAX_ENTRIES) { result.truncated = true; break; }
      const { name } = entry;
      const path = join(dir, name);
      try {
        if (dirs[depth]?.test(name)) {
          if (entry.isDirectory()) await visit(path, depth + 1);
          else if (entry.isSymbolicLink()) result.skipped++;
          if (entries > MAX_ENTRIES) break;
          continue;
        }
        // Codex 只识别 sessions 下或 YYYY/MM/DD 下的 rollout 文件。
        // Claude 只认直接处于单个项目目录下的 UUID 主会话，不进入子智能体或工具目录。
        if (depth !== dirs.length && !(format.allowRoot && depth === 0)) continue;
        const id = format.name.exec(name)?.[1];
        if (!id || !UUID.test(id)) continue;
        if (!entry.isFile()) { result.skipped++; continue; }
        const stat = await lstat(path, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n) { result.skipped++; continue; }
        candidates.push({ path, id: id.toLowerCase(), stat });
      } catch {
        check(signal);
        result.skipped++;
      }
    }
  }

  try {
    const base = resolve(home);
    if (!(await lstat(base)).isDirectory()) { result.skipped++; return candidates; }
    // 主目录的父级允许系统路径别名（如 macOS 的 /var），主目录本身和下级不允许链接。
    const owner = join(await realpath(base), format.base);
    check(signal);
    if (!await directory(owner)) { result.skipped++; return candidates; }
    await visit(join(owner, format.root), 0);
  } catch (error) {
    check(signal);
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') result.missing = true;
    else result.skipped++;
  }
  // 会话可能在创建后数月继续使用，不能用目录日期排除较早创建的会话。
  candidates.sort((a, b) => Number(b.stat.mtimeMs - a.stat.mtimeMs) || a.path.localeCompare(b.path));
  if (candidates.length > MAX_FILES) {
    result.truncated = true;
    candidates.length = MAX_FILES;
  }
  return candidates;
}

/** 先检查完整路径，打开后再用文件描述符核对身份。整个读取过程沿用同一个描述符。 */
async function openHistory(candidate: Candidate, signal: AbortSignal) {
  const { path, stat } = candidate;
  if (await realpath(path) !== path) return null;
  check(signal);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat({ bigint: true });
    if (current.isFile() && current.nlink === 1n && current.dev === stat.dev && current.ino === stat.ino &&
        await realpath(path) === path) return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return null;
}

async function readLines(handle: FileHandle, size: number, signal: AbortSignal, consume: (line: string | null) => boolean) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const buffer = Buffer.allocUnsafe(CHUNK);
  let bytes = 0;
  let chunks: Buffer[] = [];
  let length = 0;
  function finish(): boolean {
    let line: string | null = null;
    if (length <= MAX_LINE) {
      try { line = decoder.decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length)); }
      catch { /* 非 UTF-8 或超长行计为跳过。 */ }
    }
    chunks = [];
    length = 0;
    return consume(line);
  }
  while (bytes < size) {
    check(signal);
    const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK, size - bytes), bytes);
    check(signal);
    if (!bytesRead) break;
    bytes += bytesRead;
    const chunk = buffer.subarray(0, bytesRead);
    for (let start = 0; start < bytesRead;) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? bytesRead : end);
      length += part.byteLength;
      // 跨块数据要复制。单块内的行在复用缓冲区前完成解析。
      if (length <= MAX_LINE) chunks.push(end < 0 ? Buffer.from(part) : part);
      if (end < 0) break;
      if (!finish()) return;
      start = end + 1;
    }
  }
  if (length) finish();
}

export async function readUsageHistory(options: HistoryOptions): Promise<HistoryResult> {
  const { home, provider, since, until, signal } = options;
  if (typeof home !== 'string' || !isAbsolute(home) || home.includes('\0') || home.split(sep).includes('..') ||
      !historyProvider(provider) || !Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since > until) {
    throw new TypeError('用量历史参数无效');
  }
  check(signal);
  const result: HistoryResult = { records: [], truncated: false, skipped: 0, files: 0, missing: false };
  const candidates = await discover(options, result);
  const rows = new Map<string, HistoryUsage>();
  let bytes = 0;
  let lines = 0;
  for (const candidate of candidates) {
    check(signal);
    if (bytes >= MAX_BYTES || lines >= MAX_LINES || rows.size >= MAX_RECORDS) {
      result.truncated = true;
      break;
    }
    try {
      const handle = await openHistory(candidate, signal);
      if (!handle) { result.skipped++; continue; }
      try {
        result.files++;
        const parse = formats[provider].parser(candidate.id);
        const size = Math.min(Number(candidate.stat.size), MAX_BYTES - bytes);
        if (size < Number(candidate.stat.size)) result.truncated = true;
        // 先扣预算，遇到部分读取后失败的文件也不能无限制重试。
        bytes += size;
        await readLines(handle, size, signal, line => {
          if (++lines > MAX_LINES || rows.size >= MAX_RECORDS) { result.truncated = true; return false; }
          if (line === null) { result.truncated = true; result.skipped++; return true; }
          if (!line.trim()) return true;
          check(signal);
          let event;
          try { event = parse(JSON.parse(line)); }
          catch { result.skipped++; return true; }
          if (event === false) { result.skipped++; return true; }
          if (!event || event.value.at < since || event.value.at > until) return true;
          const prior = rows.get(event.key);
          if (!prior || prior.outputTokens < event.value.outputTokens ||
              (prior.outputTokens === event.value.outputTokens && prior.inputTokens < event.value.inputTokens)) {
            rows.set(event.key, event.value);
          }
          return true;
        });
      } finally { await handle.close(); }
    } catch {
      check(signal);
      result.skipped++;
    }
  }
  check(signal);
  result.records = [...rows.values()].sort((a, b) => a.at - b.at);
  return result;
}
