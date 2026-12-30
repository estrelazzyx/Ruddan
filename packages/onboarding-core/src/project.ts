/**
 * 打开或克隆项目（FR-INS-03 的第二件事）。
 *
 * 克隆只调用 git，全部用参数数组、不经过 shell，也不执行项目里的任何命令：工作树、安装命令、`marina.json` 归工作区模块管。
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';

export type ProjectErrorCode =
  | 'E_NOT_A_DIRECTORY'
  | 'E_BAD_REMOTE'
  | 'E_BAD_REF'
  | 'E_BAD_NAME'
  | 'E_BAD_DEPTH'
  | 'E_DESTINATION_EXISTS'
  | 'E_CLONE_FAILED'
  | 'E_TIMEOUT';

export class ProjectError extends Error {
  readonly code: ProjectErrorCode;

  constructor(code: ProjectErrorCode, message: string) {
    super(message);
    this.name = 'ProjectError';
    this.code = code;
  }
}

export interface OpenedProject {
  /** 规范化后的真实路径。 */
  path: string;
  name: string;
  /** 项目根是否放了 `marina.json`。这里只报告有没有，不解析。 */
  hasMarinaConfig: boolean;
}

/** 打开一个已有的目录。返回真实路径（符号链接会被解析掉）。 */
export async function openProject(path: string): Promise<OpenedProject> {
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new ProjectError('E_NOT_A_DIRECTORY', `目录不存在：${path}`);
  }
  if (!(await stat(real)).isDirectory()) {
    throw new ProjectError('E_NOT_A_DIRECTORY', `不是目录：${path}`);
  }
  return { path: real, name: basename(real), hasMarinaConfig: existsSync(join(real, 'marina.json')) };
}

function fail(code: ProjectErrorCode, message: string): never {
  throw new ProjectError(code, message);
}

/**
 * 仓库地址的准入条件。挡的是选项注入和传输助手写法，以及写在地址里的账号或令牌
 * （凭据只存操作系统的凭据库，FR-SEC-03）。
 */
export function validateRemote(remote: string): void {
  const value = remote.trim();
  if (value.length === 0 || (/\s/.test(value) && !isAbsolute(value)) || /[\u0000-\u001f]/.test(value)) {
    fail('E_BAD_REMOTE', '仓库地址为空，或者含有空白、控制字符');
  }
  if (value.startsWith('-')) fail('E_BAD_REMOTE', '仓库地址不能以 - 开头');
  if (value.includes('::')) fail('E_BAD_REMOTE', '不支持传输助手这种写法的仓库地址');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      fail('E_BAD_REMOTE', '仓库地址不是合法的地址');
    }
    // 密码位置上一定不放东西。http(s) 的用户名位置也不放：令牌常被这样塞进地址。
    // ssh、git 的用户名位置只是账号名（git@github.com 这种），可以用。
    const bareUserIsFine = url.protocol === 'ssh:' || url.protocol === 'git:';
    if (url.password !== '' || (url.username !== '' && !bareUserIsFine)) {
      fail('E_BAD_REMOTE', '仓库地址里不能带账号或令牌，请使用 git 凭据助手里保存的登录方式');
    }
  }
}

function assertName(name: string): void {
  // 不允许以 . 或 - 开头，所以 `.`、`..` 和选项形状的名字都进不来。
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]*$/u.test(name) || /[. ]$/.test(name)) {
    fail('E_BAD_NAME', `得不到一个可用的目录名（${name.length > 0 ? name : '空'}），请手动指定目录名`);
  }
}

/** 从仓库地址推断目录名：`https://host/owner/repo.git` 得到 `repo`。 */
export function deriveCloneName(remote: string): string {
  const tail = remote.trim().replace(/[\\/]+$/, '').split(/[/:\\]/).pop() ?? '';
  const name = tail.endsWith('.git') ? tail.slice(0, -4) : tail;
  assertName(name);
  return name;
}

export interface CloneOptions {
  remote: string;
  /** 要检出的分支或标签。省略时用远端的默认分支。 */
  ref?: string;
  /** 克隆到哪个目录之下。必须由用户指定。 */
  parentDir: string;
  /** 目录名。省略时从地址推断。 */
  name?: string;
  /** 浅克隆的深度。 */
  depth?: number;
  /** 超时毫秒数，默认 10 分钟。 */
  timeoutMs?: number;
  /** git 输出的每一行进度。 */
  onProgress?: (line: string) => void;
}

function runGit(args: string[], timeoutMs: number, onProgress?: (line: string) => void): Promise<void> {
  return new Promise<void>((settle, reject) => {
    const child = execFile(
      'git',
      args,
      {
        // 不弹出交互式的密码提示：没有人回答，进程会一直挂着。登录用凭据助手里已有的方式。
        env: { ...process.env, GIT_ALLOW_PROTOCOL: 'https:ssh:file:git', GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' },
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, _stdout, stderr) => {
        if (error === null) {
          settle();
        } else if (error.killed || error.signal !== null) {
          reject(new ProjectError('E_TIMEOUT', `克隆超过 ${timeoutMs} 毫秒还没有完成，已终止`));
        } else {
          const detail = stderr.trim().split('\n').slice(-3).join('；');
          reject(new ProjectError('E_CLONE_FAILED', detail.length > 0 ? `git clone 失败：${detail}` : 'git clone 失败'));
        }
      },
    );
    // 启动失败等情况会同时触发 error 事件和回调，由回调统一处理，这里只防它变成未捕获的异常。
    child.on('error', () => {});
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      const line = chunk.trim();
      if (line.length > 0) onProgress?.(line);
    });
  });
}

export async function cloneProject(options: CloneOptions): Promise<OpenedProject> {
  const remote = options.remote.trim();
  validateRemote(remote);
  const ref = options.ref?.trim() ?? '';
  // 以字母、数字、下划线开头，所以不可能被 git 当成选项。
  if (ref !== '' && !/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(ref)) {
    fail('E_BAD_REF', '分支或标签的名字不合法');
  }
  if (options.depth !== undefined && !(Number.isInteger(options.depth) && options.depth > 0)) {
    fail('E_BAD_DEPTH', '克隆深度必须是正整数');
  }
  const name = options.name ?? deriveCloneName(remote);
  assertName(name);
  const parent = resolve(options.parentDir);
  await mkdir(parent, { recursive: true });
  const destination = join(parent, name);
  if (existsSync(destination)) {
    fail('E_DESTINATION_EXISTS', `目标目录已经存在：${destination}`);
  }

  // 克隆时不继承本机的 checkout 钩子或模板，不自动递归子模块。
  const args = ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), 'clone', '--template=', '--no-recurse-submodules'];
  if (ref !== '') args.push('--branch', ref);
  if (options.depth !== undefined) args.push('--depth', String(options.depth));
  // `--` 之后只当地址和目录，不会被当成选项。
  args.push('--', remote, destination);
  await runGit(args, options.timeoutMs ?? 10 * 60_000, options.onProgress);
  return openProject(destination);
}
