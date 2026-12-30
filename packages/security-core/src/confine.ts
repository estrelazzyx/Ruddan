/**
 * 写入限定与读取授权（FR-SEC-04）。
 *
 * 工作区根是唯一的默认可写范围。这里的函数都先把路径规范化（已存在的每一段取真实路径），再判断是否落在根内：
 * 符号链接指向根外就拒绝，指向根内就放行。越界时抛出带稳定错误码的 ConfineError，调用方可以映射成协议错误。
 * 环境不是沙箱（DP-5）：这里挡的是「路径被构造到工作区之外」，不是同机的恶意进程。
 * 按 POSIX 路径实现，Windows 的盘符与反斜杠还没有适配。
 */
import { constants } from 'node:fs';
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export type ConfineErrorCode =
  /** 路径解析之后落在了根之外。 */
  | 'E_ESCAPE_ROOT'
  /** 根不是存在的目录。 */
  | 'E_NOT_DIRECTORY'
  /** 最后一跳是符号链接，拒绝跟随。 */
  | 'E_SYMLINK_LAST_HOP'
  /** 目标存在，但不是普通文件。 */
  | 'E_NOT_REGULAR_FILE';

export class ConfineError extends Error {
  readonly code: ConfineErrorCode;
  readonly path: string;

  constructor(code: ConfineErrorCode, path: string, message: string) {
    super(message);
    this.name = 'ConfineError';
    this.code = code;
    this.path = path;
  }
}

function errno(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

/**
 * 像内核那样逐段解析一个绝对路径：遇到符号链接就地取真实路径，再处理后面的 `..`。
 * 先按字面消掉 `..` 是错的：`link/../x` 里的 `..` 指的是链接目标所在的目录。
 * 不存在的尾段原样保留。每一段都取真实路径，大小写也会回到磁盘上的写法（macOS 默认不区分大小写）。
 */
export function canonicalPath(path: string): string {
  let current: string = sep;
  for (const part of path.split(sep)) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    try {
      current = realpathSync.native(next);
    } catch (error) {
      const code = errno(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      current = next;
    }
  }
  return current;
}

/** candidate 是否落在 root 之内（含 root 自身）。两者都应当已经规范化。 */
export function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** 目录的真实路径。目录必须已经存在。 */
export function realDirectory(dir: string): string {
  let real: string;
  try {
    real = realpathSync.native(resolve(dir));
  } catch {
    throw new ConfineError('E_NOT_DIRECTORY', dir, `目录不存在：${dir}`);
  }
  if (!statSync(real).isDirectory()) {
    throw new ConfineError('E_NOT_DIRECTORY', dir, `不是目录：${dir}`);
  }
  return real;
}

function assertInside(real: string, absolute: string, shown: string): string {
  const candidate = canonicalPath(absolute);
  if (!isInside(real, candidate)) {
    throw new ConfineError('E_ESCAPE_ROOT', shown, `路径越出了工作区根：${shown}`);
  }
  return candidate;
}

/** 把 target 解析成规范化的绝对路径，并确认它落在 root 之内；否则抛出 E_ESCAPE_ROOT。 */
export function resolveInside(root: string, target: string): string {
  const real = realDirectory(root);
  return assertInside(real, isAbsolute(target) ? target : `${real}${sep}${target}`, target);
}

/**
 * 打开一个已经确认在 root 之内的文件，并在打开之后复核。
 *
 * 复核挡的是「解析与打开之间路径被换掉」：最后一跳用 O_NOFOLLOW 打开；打开后再解析一次路径，
 * 并核对打开到的文件就是此刻根内那个路径上的文件。
 * 调用方负责 closeSync。失败时不会留下本次新建的文件。
 */
export function openInsideRoot(root: string, candidate: string, flags: number, mode?: number): number {
  const real = realDirectory(root);
  let existed = true;
  try {
    lstatSync(candidate);
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error;
    existed = false;
  }
  let fd: number;
  try {
    fd = openSync(candidate, flags | constants.O_NOFOLLOW, mode);
  } catch (error) {
    if (errno(error) === 'ELOOP') {
      throw new ConfineError('E_SYMLINK_LAST_HOP', candidate, `最后一跳是符号链接，拒绝跟随：${candidate}`);
    }
    throw error;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) {
      throw new ConfineError('E_NOT_REGULAR_FILE', candidate, `不是普通文件：${candidate}`);
    }
    const now = assertInside(real, candidate, candidate);
    const here = lstatSync(now);
    if (here.dev !== opened.dev || here.ino !== opened.ino) {
      throw new ConfineError('E_ESCAPE_ROOT', candidate, `打开到的不是工作区根内的文件：${candidate}`);
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    // 本次新建的文件如果落到了别处，尽力删掉，不留痕迹。
    if (!existed && flags & constants.O_CREAT) {
      try {
        unlinkSync(candidate);
      } catch {
        // 删不掉也只能如此：文件是空的，没有写入任何内容。
      }
    }
    throw error;
  }
}

export interface WriteInsideOptions {
  /** 父目录不存在时逐级创建。默认不创建，直接抛出 ENOENT。 */
  mkdir?: boolean;
  /** 新建文件时的权限位，默认 0o644。 */
  mode?: number;
}

/**
 * 把数据写进工作区根内的一个文件，返回规范化后的真实路径。
 * 目标是符号链接时，指向根内就写到它指向的文件，指向根外或悬空都拒绝。
 */
export function writeFileInside(
  root: string,
  target: string,
  data: string | Uint8Array,
  options: WriteInsideOptions = {},
): string {
  const real = realDirectory(root);
  const candidate = resolveInside(real, target);
  if (options.mkdir) mkdirSync(dirname(candidate), { recursive: true });
  // 先不截断：复核通过之后才清空原内容，免得截断到一个根外的同名文件。
  const fd = openInsideRoot(real, candidate, constants.O_WRONLY | constants.O_CREAT, options.mode ?? 0o644);
  try {
    const bytes =
      typeof data === 'string' ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    ftruncateSync(fd, 0);
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    return candidate;
  } finally {
    closeSync(fd);
  }
}

export interface ReadScopeOptions {
  workspaceRoot: string;
  /** 用户显式授权可以读取的其他目录。 */
  grantedRoots?: readonly string[];
}

export interface ReadScope {
  /** 当前可读的全部根（真实路径）：工作区根在前，之后是授权目录。 */
  readonly roots: readonly string[];
  /** 能读则返回规范化后的真实路径；不能读抛出 E_ESCAPE_ROOT。相对路径按工作区根解析。 */
  assertReadable(target: string): string;
  isReadable(target: string): boolean;
}

/**
 * 读取范围。默认只有工作区根之内可读，范围之外必须由用户显式授权（FR-SEC-04 的「读取范围单独授权」）。
 * 授权有变化时重新创建一个。
 */
export function createReadScope(options: ReadScopeOptions): ReadScope {
  const workspace = realDirectory(options.workspaceRoot);
  const roots = [workspace, ...(options.grantedRoots ?? []).map((dir) => realDirectory(dir))];
  const assertReadable = (target: string): string => {
    const candidate = canonicalPath(isAbsolute(target) ? target : `${workspace}${sep}${target}`);
    if (!roots.some((root) => isInside(root, candidate))) {
      throw new ConfineError('E_ESCAPE_ROOT', target, `读取范围之外，需要单独授权：${target}`);
    }
    return candidate;
  };
  return {
    roots,
    assertReadable,
    isReadable: (target) => {
      try {
        assertReadable(target);
        return true;
      } catch (error) {
        if (error instanceof ConfineError) return false;
        throw error;
      }
    },
  };
}
