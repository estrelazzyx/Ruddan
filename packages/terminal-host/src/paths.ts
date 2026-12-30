import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, win32 } from 'node:path';

/** 终端宿主的几个文件。都在数据目录里，只有本用户可读。 */
export interface TerminalHostPaths {
  /** 主进程与宿主之间的 Unix 套接字或 Windows 本机命名管道。 */
  socketPath: string;
  /** 令牌文件。主进程和宿主都从它读令牌，用来互相证明身份。 */
  tokenPath: string;
  pidPath: string;
  logPath: string;
}

/** Windows 管道没有普通文件属性。进程标记只决定是否尝试连接，真正接回仍需握手。 */
export function hasHostMarker(paths: TerminalHostPaths, platform = process.platform): boolean {
  return existsSync(platform === 'win32' ? paths.pidPath : paths.socketPath);
}

/** macOS 的套接字路径最长 104 字节，Linux 是 108。留一点余量。 */
const MAX_SOCKET_BYTES = 100;

/** 显式指定 runtime 可与在该目录内监听的旧版宿主互通。 */
export function terminalHostPaths(dataDir: string, platform = process.platform, runtime?: string): TerminalHostPaths {
  const direct = join(dataDir, 'term-host.sock');
  let socketPath = direct;
  if (platform === 'win32') {
    const digest = createHash('sha256').update(win32.resolve(dataDir).toLowerCase()).digest('hex');
    socketPath = '\\\\.\\pipe\\marina-term-host-' + digest;
  } else if (Buffer.byteLength(direct) > MAX_SOCKET_BYTES) {
    // 命令行、桌面和用户服务可能有不同的 XDG_RUNTIME_DIR 和 TMPDIR。
    // 新宿主使用同一账号的固定短地址。升级时仍优先接回运行中的旧宿主。
    const digest = createHash('sha256').update(dataDir).digest('hex').slice(0, 16);
    const stable = join(fallbackDirectory(), digest + '.sock');
    const previous = shortSocket(runtime ?? runtimeDir(), digest);
    socketPath = stable;
    if (previous !== stable && !existsSync(stable) && (runtime !== undefined || existsSync(previous))) {
      socketPath = previous;
    }
  }
  return {
    socketPath,
    tokenPath: join(dataDir, 'term-host.token'),
    pidPath: join(dataDir, 'term-host.pid'),
    logPath: join(dataDir, 'term-host.log'),
  };
}

const fallbackDirectory = () => join('/tmp', 'marina-term-' + process.getuid?.());

function shortSocket(runtime: string, digest: string): string {
  // 优先使用原来的名称，升级后仍能接回存活的宿主。临时目录本身也可能太长。
  if (isAbsolute(runtime)) {
    for (const name of ['marina-term-host-' + digest + '.sock', 't-' + digest]) {
      const path = join(runtime, name);
      if (Buffer.byteLength(path) <= MAX_SOCKET_BYTES) return path;
    }
  }
  return join(fallbackDirectory(), digest + '.sock');
}

/** Windows 管道没有文件目录。启动端和宿主应使用相同的路径规则。 */
export function ensureHostDirectories(
  paths: Pick<TerminalHostPaths, 'socketPath' | 'tokenPath'>,
  platform = process.platform,
) {
  if (platform !== 'win32') {
    const dir = dirname(paths.socketPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (dir === fallbackDirectory()) {
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
        throw new Error('终端宿主需要当前用户独占的短路径目录');
      }
    }
  }
  mkdirSync(dirname(paths.tokenPath), { recursive: true, mode: 0o700 });
}

function runtimeDir(): string {
  const runtime = process.env.XDG_RUNTIME_DIR;
  return runtime !== undefined && isAbsolute(runtime) ? runtime : tmpdir();
}

/** 读令牌。文件不存在或内容为空时返回 null。 */
export function readToken(path: string): string | null {
  try {
    const token = readFileSync(path, 'utf8').trim();
    return token === '' ? null : token;
  } catch {
    return null;
  }
}

/**
 * 确保有令牌可用，返回它。
 * 已经有一份内容完好的就读现成的，不去覆盖：两个主进程同时启动时，后来的一方必须用先到的那一方的令牌。
 * 文件在、内容却是空的（上一次写到一半崩了），就把它补好，否则宿主永远起不来。
 * 顺带把被放宽的权限收回到只有本用户可读写。
 */
export function ensureToken(path: string): string {
  const existing = readToken(path);
  if (existing !== null) {
    tighten(path);
    return existing;
  }
  const token = randomBytes(32).toString('hex');
  try {
    writeFileExclusive(path, token);
  } catch {
    // 没能独占创建：要么别人刚好先写好了，要么那是个空文件。
    const again = readToken(path);
    if (again !== null) {
      tighten(path);
      return again;
    }
    writeFileOverwrite(path, token);
  }
  return token;
}

function writeFileExclusive(path: string, token: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, `${token}\n`);
  } finally {
    closeSync(fd);
  }
}

function writeFileOverwrite(path: string, token: string): void {
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
}

function tighten(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    // 改不了权限也不该拦住启动：数据目录本身只有本用户进得来。
  }
}
