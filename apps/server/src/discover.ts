import { execFile, spawn } from 'node:child_process';
import { buildChildEnv } from './providers/policy.ts';
import { windowsPrograms } from './windows-program.ts';
import { constants } from 'node:fs';
import { accessSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import type { DiscoveryReport, ProviderFinding } from '@marina/contracts';

export interface ResolvedCommand {
  /** 首元素已换成绝对路径的命令。 */
  command: string[];
  /** 命令能用，但有需要让用户知道的事。 */
  warning: string | null;
}

export function isExecutableFile(file: string): boolean {
  if (process.platform === 'win32' && !/\.(exe|com)$/i.test(file)) return false;
  try {
    if (!statSync(file).isFile()) return false;
  } catch {
    return false;
  }
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 在一个 PATH 值里找一个可执行文件。给出的本身就是路径时直接检查它。 */
export function findOnPath(name: string, pathValue: string | undefined): string | null {
  if (process.platform === 'win32') return windowsPrograms(name, pathValue).find(isExecutableFile) ?? null;
  if (name.includes('/') || isAbsolute(name)) return isExecutableFile(name) ? name : null;
  for (const dir of (pathValue ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

const MARKER = '__MARINA_PATH__';
const PRINT_PATH = `printf '%s\\n' "${MARKER}$PATH"`;

/**
 * 问用户的登录 shell 要 PATH。
 * 从图形界面或后台服务启动的进程拿不到 nvm、volta、mise 这类工具加的路径，只有登录 shell 知道。
 * 取不到时返回 null，调用方要能在这种情况继续工作。
 */
export function loginShellPath(options: { shell?: string | null; timeoutMs?: number } = {}): Promise<string | null> {
  if (process.platform === 'win32') return Promise.resolve(null);
  const shell = options.shell === undefined ? (process.env.SHELL ?? null) : options.shell;
  if (shell === null || !isExecutableFile(shell)) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const child = spawn(shell, ['-ilc', PRINT_PATH], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null);
    }, options.timeoutMs ?? 5000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
    });
    // 用户的配置文件可能往 stderr 打印任何东西，这里只认带标记的那一行。
    child.stderr.resume();
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      const line = out.split('\n').find((candidate) => candidate.startsWith(MARKER));
      const value = line === undefined ? '' : line.slice(MARKER.length);
      finish(value === '' ? null : value);
    });
  });
}

/** 取一个程序的版本号。这是被动的版本检查，不会启动会话，也不会触发登录。 */
export function versionOf(binary: string, timeoutMs = 3000, searchPath?: string): Promise<string | null> {
  return new Promise((resolve) => {
    const env = buildChildEnv(process.env, searchPath ? { PATH: searchPath } : {});
    delete env.SSH_AUTH_SOCK;
    delete env.SSH_AGENT_PID;
    const child = execFile(
      binary,
      ['--version'],
      { timeout: timeoutMs, maxBuffer: 64 * 1024, env, encoding: 'utf8', killSignal: 'SIGKILL' },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const line = stdout.split('\n').find((candidate) => candidate.trim() !== '') ?? '';
        resolve(line.trim().slice(0, 200) || null);
      },
    );
    child.stdin?.end();
  });
}

/**
 * 把用户给的命令变成可直接启动的命令：先看服务进程自己的 PATH，
 * 再看登录 shell 的 PATH。两边都没有时返回 null。
 */
export function resolveWithPaths(
  command: string[],
  paths: { service: string | undefined; shell: string | null },
): ResolvedCommand | null {
  const [name, ...args] = command;
  if (name === undefined) return null;
  const onServicePath = findOnPath(name, paths.service);
  if (onServicePath !== null) return { command: [onServicePath, ...args], warning: null };
  const onShellPath = paths.shell === null ? null : findOnPath(name, paths.shell);
  if (onShellPath === null) return null;
  return {
    command: [onShellPath, ...args],
    warning: `“${name}”不在服务进程的 PATH 里，这次按登录 shell 的 PATH 找到了它。`,
  };
}

/** 智能体自检：只做存在性与版本检查（FR-INS-03），并把三类原因分开报告。 */
export async function runDiscovery(
  binaries: readonly string[],
  shellPath: string | null,
  now: () => number = Date.now,
  overrides: ReadonlyMap<string, string> = new Map(),
): Promise<DiscoveryReport> {
  const findings = await Promise.all(
    binaries.map(async (binary): Promise<ProviderFinding> => {
      const custom = overrides.get(binary);
      if (custom !== undefined) {
        if (!isExecutableFile(custom)) return { binary, status: 'overrideInvalid', path: custom };
        return { binary, status: 'found', customPath: true, path: custom, version: await versionOf(custom), loginState: 'unknown' };
      }
      const onServicePath = findOnPath(binary, process.env.PATH);
      if (onServicePath !== null) {
        return {
          binary,
          status: 'found',
          path: onServicePath,
          version: await versionOf(onServicePath),
          loginState: 'unknown',
        };
      }
      const onShellPath = shellPath === null ? null : findOnPath(binary, shellPath);
      if (onShellPath !== null) return { binary, status: 'notOnServicePath', path: onShellPath,
        version: await versionOf(onShellPath, undefined, shellPath ?? undefined) };
      return { binary, status: 'notInstalled' };
    }),
  );
  return { servicePath: process.env.PATH ?? '', shellPath, findings, checkedAt: now() };
}

/** 登录 shell 的 PATH 取起来慢，取一次之后复用；取不到就不再重试。 */
export class LazyShellPath {
  private promise: Promise<string | null> | null = null;

  get(): Promise<string | null> {
    if (this.promise === null) this.promise = loginShellPath();
    return this.promise;
  }
}
