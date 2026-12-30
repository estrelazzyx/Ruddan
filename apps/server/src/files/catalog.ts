import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { RpcError, type RpcResult } from '@marina/contracts';
import { git } from '@marina/git-core';
import { createRedactor } from '@marina/security-core';
import { type FileRoot, unavailable } from './root.ts';

const pageSize = 80;
const maxText = 128 * 1024;
const reserved = /^(?:node_modules|__pycache__|coverage|credentials?|secrets?|keystore|id_rsa|id_dsa|id_ecdsa|id_ed25519)$/i;
const sensitive = /(?:^|[._-])(?:auth|credentials?|secrets?|passwords?|private[_-]?key|service[_-]?account|tokens?)\.(?:json|toml|txt|ya?ml|xml|ini|properties|env|conf|csv)(?:\.|$)|\.(?:p12|pem|jks|key|pfx|keystore|kdbx|der|crt|db|sqlite3?)(?:-wal|-shm)?$/i;
const visibleDotNames = new Set(['.editorconfig', '.gitignore', '.gitattributes', '.github']);

export function validPath(path: string) {
  if (!path || path.length > 2048 || /[\x00-\x1f\x7f\\:\ufffd]/.test(path)) return false;
  const parts = path.split('/');
  return parts.length <= 48 && parts.every(part => !!part && part.length <= 255 &&
    (!part.startsWith('.') || visibleDotNames.has(part)) && !/[. ]$/.test(part) &&
    !/^(?:con|nul|aux|prn|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part) &&
    !reserved.test(part) && !sensitive.test(part));
}

// 即便索引还有被删除或换过的条目，也只读眼下真实存在的普通文件。嵌套仓库另开项目。
async function inspect(root: FileRoot, path: string) {
  if (!validPath(path)) return;
  let full = root.path;
  const parts = path.split('/');
  for (let i = 0; i < parts.length; i++) {
    full = join(full, parts[i]!);
    if (root.excluded.has(full)) return;
    const stat = await lstat(full, { bigint: true }).catch(() => null);
    if (!stat || stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      const nested = await lstat(join(full, '.git')).then(() => true, err => err.code !== 'ENOENT');
      if (nested) return;
    } else if (i < parts.length - 1 || !stat.isFile() || stat.nlink !== 1n) return;
    if (i === parts.length - 1 && await realpath(full).catch(() => null) === full) {
      return { full, stat, kind: stat.isDirectory() ? 'directory' as const : 'file' as const };
    }
  }
}

async function gitFiles(root: FileRoot, path: string) {
  try {
    const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
    if (path) args.push('--', ':(literal)' + path);
    const { stdout } = await git(args, { cwd: root.path, reviewRead: true, timeoutMs: 5000, maxOutputBytes: 8 * 1024 * 1024 });
    return stdout.split('\0');
  } catch {
    throw new RpcError('unavailable', '无法列出当前 Git 目录，请检查仓库或缩小查找范围');
  }
}

type Listing = RpcResult<'workspace.files'>;
type Entry = Listing['entries'][number];

async function candidates(root: FileRoot, dir: string, query: string) {
  const choices = new Map<string, Entry>();
  const prefix = dir ? dir + '/' : '';
  let limited = false;
  if (root.git) {
    const paths = await gitFiles(root, dir);
    for (const path of paths) {
      if (!path.startsWith(prefix) || !validPath(path)) continue;
      const relative = path.slice(prefix.length);
      const at = relative.indexOf('/');
      if (query) {
        if (!relative.toLowerCase().includes(query)) continue;
      } else if (at >= 0) {
        const folder = prefix + relative.slice(0, at);
        choices.set(folder, { kind: 'directory', path: folder });
        if (choices.size >= 20_000) { limited = true; break; }
        continue;
      }
      choices.set(path, { kind: 'file', path });
      if (choices.size >= 20_000) { limited = true; break; }
    }
  } else {
    // 普通项目没有 Git 索引。逐层列目录，只有手动搜索才会继续往下走。
    const pending = [dir];
    let visited = 0;
    scan: for (const folder of pending) {
      if (folder && (await inspect(root, folder))?.kind !== 'directory') continue;
      const handle = await opendir(join(root.path, folder));
      for await (const item of handle) {
        if (++visited > 10_000) { limited = true; break scan; }
        const path = folder ? folder + '/' + item.name : item.name;
        if ((!item.isFile() && !item.isDirectory()) || !validPath(path)) continue;
        if (query && item.isDirectory()) {
          if (pending.length < 512) pending.push(path);
          else limited = true;
        }
        if (query && !path.slice(prefix.length).toLowerCase().includes(query)) continue;
        choices.set(path, { kind: item.isDirectory() ? 'directory' : 'file', path });
      }
    }
  }
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const rows = [...choices.values()].sort((a, b) =>
    (a.kind === b.kind ? collator.compare(a.path, b.path) || a.path.localeCompare(b.path) : a.kind === 'directory' ? -1 : 1));
  return { rows, limited };
}

export async function list(root: FileRoot, path: string, query: string, offset: number): Promise<Listing> {
  if (path && (await inspect(root, path))?.kind !== 'directory') unavailable();
  const { rows, limited } = await candidates(root, path, query);
  const entries: Entry[] = [];
  let index = offset;
  // 页后位置按目录候选项计，不向客户端返回过滤掉的名称。
  while (index < rows.length && entries.length < pageSize && index - offset < pageSize * 2) {
    const portion = rows.slice(index, index + Math.min(6, pageSize - entries.length));
    index += portion.length;
    const checked = await Promise.all(portion.map(entry => inspect(root, entry.path)));
    entries.push(...portion.filter((entry, i) => checked[i]?.kind === entry.kind));
  }
  return { entries, limited, ...(index < rows.length ? { nextOffset: index } : {}) };
}

export async function preview(root: FileRoot, path: string): Promise<RpcResult<'workspace.preview'>> {
  const entry = await inspect(root, path);
  if (entry?.kind !== 'file') unavailable();
  if (root.git && !(await gitFiles(root, path)).includes(path)) unavailable();
  const handle = await open(entry.full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const file = await handle.stat({ bigint: true });
    if (!file.isFile() || file.nlink !== 1n || file.dev !== entry.stat.dev || file.ino !== entry.stat.ino) unavailable();
    const bytes = Number(file.size);
    if (bytes > maxText) return { kind: 'large', path, bytes };
    const data = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(data, 0, bytes, 0);
    const end = await inspect(root, path);
    if (!end || bytesRead !== bytes || file.dev !== end.stat.dev || file.ino !== end.stat.ino ||
        file.mtimeNs !== end.stat.mtimeNs || file.size !== end.stat.size) {
      throw new RpcError('conflict', '文件内容已更改，请刷新');
    }
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
    catch { return { kind: 'binary', path, bytes }; }
    if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) return { kind: 'binary', path, bytes };
    // 巨型压缩行不适合小窗阅读，也不交给多轮文本脱敏和换行。
    if (text.split('\n').some(line => line.length > 4096)) return { kind: 'large', path, bytes };
    const safe = createRedactor().redact(text);
    if (typeof safe !== 'string') unavailable();
    return { kind: 'text', text: safe, redacted: safe !== text, path, bytes };
  } finally { await handle.close(); }
}
