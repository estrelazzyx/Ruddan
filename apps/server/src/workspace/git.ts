/**
 * 调用 git 的唯一入口：全部用参数数组，不进 shell；
 * 子进程只拿到白名单里的环境变量，服务端手里的密钥不会流进去。
 */
import { execFile, spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

/** git 报错时带上参数、退出码和标准错误，方便原样写进事件。 */
export class GitError extends Error {
  readonly args: readonly string[];
  readonly status: number | null;
  readonly stderr: string;

  constructor(args: readonly string[], status: number | null, stderr: string) {
    super(`git ${args.join(' ')} 失败（退出码 ${status === null ? '无' : status}）：${stderr.trim()}`);
    this.name = 'GitError';
    this.args = args;
    this.status = status;
    this.stderr = stderr;
  }
}

export interface RunGitOptions {
  /** 用一份临时索引代替用户自己的暂存区；检查点靠它做到不碰用户的暂存区。 */
  indexFile?: string;
  /** 额外的环境变量，只覆盖这里给出的键。 */
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  /** 额外视为成功的退出码。 */
  okCodes?: readonly number[];
  /** 写到标准输入的内容。 */
  input?: string;
}

/** 从服务进程继承给 git 的环境变量。 */
const INHERITED = [
  'PATH',
  'HOME',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'SHELL',
  'XDG_CONFIG_HOME',
  'SSH_AUTH_SOCK',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
] as const;

/** 强制设置的值：不进交互、不换页、不打开编辑器、不留可选锁。 */
const FORCED: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  GIT_EDITOR: ':',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
};

const FALLBACK_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

function childEnv(options: RunGitOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of INHERITED) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(FORCED)) env[key] = value;
  if (env.PATH === undefined) env.PATH = FALLBACK_PATH;
  for (const [key, value] of Object.entries(options.env ?? {})) env[key] = value;
  if (options.indexFile !== undefined) env.GIT_INDEX_FILE = options.indexFile;
  return env;
}

let gitBinary: string | null = null;

/** 找到 git 可执行文件。服务进程的 PATH 可能很短（例如由 launchd 启动），所以常见位置也试一遍。 */
function findGit(): string {
  if (gitBinary !== null) return gitBinary;
  const candidates = [process.env.MARINA_GIT, 'git', '/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === '') continue;
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (probe.status === 0) {
      gitBinary = candidate;
      return candidate;
    }
  }
  gitBinary = 'git';
  return 'git';
}

function checkArgs(cwd: string, args: readonly string[]): void {
  if (!isAbsolute(cwd)) throw new Error(`git 的工作目录必须是绝对路径：${cwd}`);
  if (args.length === 0) throw new Error('git 缺少子命令');
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) throw new Error('git 的参数不合法');
  }
}

// 列表、最终复核和移除使用相同的本地视图。检查不采用替换对象，也不依赖文件监视器的缓存。
const checkoutConfig = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false'];
const checkoutOptions = { env: { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' } };

export function runCheckoutGit(cwd: string, args: readonly string[]): string {
  return runGit(cwd, [...checkoutConfig, ...args], checkoutOptions);
}

/** 工作树列表在后台读 Git 状态，不能让大目录的扫描阻塞消息和终端。 */
export function readGit(cwd: string, args: readonly string[]): Promise<string> {
  checkArgs(cwd, args);
  return new Promise((resolve, reject) => {
    execFile(findGit(), [...checkoutConfig, ...args], {
      cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 8 * 1024 * 1024,
      env: childEnv(checkoutOptions),
    }, (error, stdout, stderr) => {
      if (error) reject(new GitError(args, typeof error.code === 'number' ? error.code : null, stderr));
      else resolve(stdout);
    });
  });
}

/** 在 cwd 里执行 git，成功时返回标准输出。 */
export function runGit(cwd: string, args: readonly string[], options: RunGitOptions = {}): string {
  checkArgs(cwd, args);
  const result = spawnSync(findGit(), args, {
    cwd,
    env: childEnv(options),
    encoding: 'utf8',
    input: options.input,
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw new GitError(args, result.status, `${result.error.message}\n${result.stderr ?? ''}`);
  }
  const status = result.status;
  // 被信号结束（status 为 null）同样算失败：命令没有正常走完。
  if (status === null || (status !== 0 && !(options.okCodes ?? []).includes(status))) {
    throw new GitError(args, status, result.stderr ?? '');
  }
  return result.stdout ?? '';
}

/** 会用在 git 引用名里的标识（线程标识等）：只允许一小类安全字符，不可能被当成选项。 */
export function safeRefPart(value: string): string {
  const ok =
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !value.endsWith('.lock') && !value.includes('..');
  if (!ok) throw new Error(`这个标识不能用在 git 引用名里：${value}`);
  return value;
}

/** 仓库的顶层目录。 */
export function repositoryTop(dir: string): string {
  if (!isAbsolute(dir)) throw new Error(`目录必须是绝对路径：${dir}`);
  return runGit(dir, ['rev-parse', '--show-toplevel']).trim();
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 会触发的本地 Git hook 的文件路径（FR-PRM-07）。
 * 文件存在且可执行才算；仓库关掉了 fileMode 时，文件存在就算，宁可多报不可漏报。
 */
export function listActiveHooks(cwd: string, names: readonly string[]): string[] {
  const top = repositoryTop(cwd);
  const out = runGit(top, ['rev-parse', '--git-path', 'hooks'], { okCodes: [1] }).trim();
  if (out === '') return [];
  const dir = isAbsolute(out) ? out : resolve(top, out);
  const ignoreMode = runGit(top, ['config', '--get', 'core.fileMode'], { okCodes: [1] }).trim() === 'false';
  const active: string[] = [];
  for (const name of names) {
    const file = join(dir, name);
    try {
      if (!statSync(file).isFile()) continue;
    } catch {
      continue;
    }
    if (ignoreMode || isExecutable(file)) active.push(file);
  }
  return active;
}
