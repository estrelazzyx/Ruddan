/**
 * 本地 Git 操作的封装（FR-GIT-01 的本地部分，支撑 FR-REV 的 diff）。
 *
 * 这里只做“在本机仓库里安全地跑 git”。代码托管平台的网络接口不在这里
 * （见 @marina/forge）。工作树的管理与检查点也不在这里（那是服务端的 workspace 模块）。
 *
 * 安全底线，每条都有测试：
 *   - 只执行白名单里的子命令；凭据类命令一律不执行（FR-GIT-03）。
 *   - 一律用参数数组调用，不经过 shell。
 *   - 不强推，不删远端分支；提交不跳过钩子。
 *   - 路径限制在仓库内，并且总是放在 `--` 之后。
 *   - 环境变量只放行必要的几个；永不等在凭据提示上。
 *   - 有超时和输出上限。
 *   - 对外给出的文本里，地址中的凭据和常见的令牌一律抹掉（FR-GIT-03：令牌不得出现在日志里）。
 */
import { execFile } from 'node:child_process';
import { isAbsolute, relative, resolve } from 'node:path';

export const GIT_TIMEOUT_MS = 30_000;
export const GIT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** 空树的哈希。仓库里还没有提交时，用它当比较的起点。 */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export type GitErrorCode =
  | 'unsafe-argument'
  | 'git-missing'
  | 'git-timeout'
  | 'output-too-large'
  | 'git-failed'
  | 'not-a-repository'
  | 'outside-repository';

export class GitError extends Error {
  code: GitErrorCode;
  /** git 的退出码；没跑起来或被掐掉时为 null。 */
  exitCode: number | null;

  constructor(code: GitErrorCode, message: string, exitCode: number | null = null) {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** 允许执行的子命令。名单之外的一律拒绝。 */
const ALLOWED = new Set([
  'add', 'branch', 'cat-file', 'check-ref-format', 'checkout', 'commit', 'describe', 'diff', 'fetch', 'log',
  'ls-files', 'ls-remote', 'merge-base', 'name-rev', 'pull', 'push', 'rev-list', 'rev-parse', 'show', 'status',
  'switch', 'symbolic-ref', 'remote',
]);

/** 任何子命令都不接受的参数：它们会改写 git 的行为或指向别处。 */
const BLOCKED_ALWAYS = new Set(['-C', '-c', '--config-env', '--exec-path', '--git-dir', '--work-tree', '--namespace', '--no-verify']);

const table = (entries: Record<string, string>): ReadonlyMap<string, string> => new Map(Object.entries(entries));

/** 各个子命令里额外拒绝的参数及原因。 */
const BLOCKED_BY_COMMAND: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ['push', table({
    '--force': '不强推', '-f': '不强推', '--force-with-lease': '不强推', '--force-if-includes': '不强推',
    '--mirror': '不整库镜像推送', '--prune': '不删除远端分支', '-d': '不删除远端分支', '--delete': '不删除远端分支',
    '--all': '只推送指定的分支', '--receive-pack': '不在远端执行自定义命令', '--exec': '不在远端执行自定义命令',
  })],
  ['commit', table({ '-n': '提交不跳过钩子' })],
  ['checkout', table({ '-f': '不丢弃本地改动', '--force': '不丢弃本地改动', '-B': '不重置已有分支', '--discard-changes': '不丢弃本地改动' })],
  ['switch', table({ '-f': '不丢弃本地改动', '--force': '不丢弃本地改动', '-C': '不重置已有分支', '--discard-changes': '不丢弃本地改动' })],
  ['branch', table({ '-d': '不删除分支', '-D': '不删除分支', '--delete': '不删除分支', '-f': '不重置已有分支', '--force': '不重置已有分支', '-M': '不覆盖已有分支' })],
  ['pull', table({ '-f': '不强推', '--force': '不强推' })],
]);

export interface GitOptions {
  /** 临时审查索引，不继承外部的 GIT_INDEX_FILE。 */
  reviewIndex?: string;
  reviewRead?: boolean;
  cwd: string;
  /** 超时。默认 30 秒。 */
  timeoutMs?: number;
  /** 标准输出加标准错误的上限（字节）。超过就掐掉。 */
  maxOutputBytes?: number;
  /** git 可执行文件。测试时换成假的。 */
  gitPath?: string;
  /** 从哪个环境里取 PATH 等必要变量，默认当前进程。 */
  env?: NodeJS.ProcessEnv;
}

export interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

const ENV_PASSTHROUGH = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'TERM',
  'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CEILING_DIRECTORIES',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'PATHEXT',
]);

/** 交给 git 的环境：只放行必要的变量，并确保它不会等在凭据提示上。 */
export function gitEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ENV_PASSTHROUGH) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  // 万一还是要问，让它立刻得到一个空答案，而不是弹窗或挂住。
  env.GIT_ASKPASS = 'true';
  env.LC_ALL = 'C';
  return env;
}

function checkArgs(args: readonly string[]): string[] {
  const [command, ...rest] = args;
  if (!command || command.startsWith('-')) {
    throw new GitError('unsafe-argument', '第一个参数必须是 git 的子命令。');
  }
  // 只允许按所选的字面路径还原索引。不能带工作区选项、通配符或任意来源表达式。
  const indexOnly = command === 'restore' && rest[0] === '--staged' &&
    /^--source=(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(rest[1] ?? '') && rest[2] === '--' && rest.length > 3 &&
    rest.slice(3).every(spec => {
      const path = spec.slice(':(top,literal)'.length);
      return spec.startsWith(':(top,literal)') && !isAbsolute(path) && path.split('/').every(p => p && p !== '.' && p !== '..');
    });
  if (!ALLOWED.has(command) && !indexOnly) {
    throw new GitError('unsafe-argument', `git-core 不允许执行 git ${command}。`);
  }
  const blocked = BLOCKED_BY_COMMAND.get(command);
  for (const arg of rest) {
    if (arg.includes('\0')) throw new GitError('unsafe-argument', '参数里不能有空字符。');
    if (BLOCKED_ALWAYS.has(arg)) throw new GitError('unsafe-argument', `不接受参数 ${arg}。`);
    const reason = blocked?.get(arg.split('=', 1)[0]!);
    if (reason) throw new GitError('unsafe-argument', `git ${command} 不接受参数 ${arg}：${reason}。`);
    if (command === 'push' && arg.startsWith('+')) {
      throw new GitError('unsafe-argument', 'git push 不接受以 + 开头的引用：不强推。');
    }
  }
  return [...args];
}

/**
 * 地址里的凭据与常见的令牌。git 的报错里常带完整地址（例如
 * `https://user:token@host/...`），所以对外给出的文本都先过一遍。
 * SSH 地址里的用户名（通常是 git）不是秘密，只有带口令的才抹；HTTP 地址里的用户信息整体抹掉，
 * 因为令牌常被直接放在用户名的位置。
 */
const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/([a-z][a-z0-9+.-]*:\/\/)[^@/\s:]+:[^@/\s]+@/gi, '$1***@'],
  [/(https?:\/\/)[^@/\s]+@/gi, '$1***@'],
  [/\b(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/g, '[已抹掉的令牌]'],
  [/\b(glpat-[A-Za-z0-9_-]{12,})/g, '[已抹掉的令牌]'],
  [/\b(sk-[A-Za-z0-9_-]{16,})/g, '[已抹掉的令牌]'],
];

export function redact(text: string): string {
  let output = String(text);
  for (const [pattern, replacement] of SECRETS) output = output.replace(pattern, replacement);
  return output;
}

/**
 * 跑一次 git。失败时抛 GitError，错误信息里的凭据已抹掉。
 * 这是异步函数：参数非法时也返回被拒绝的 Promise，而不是同步抛出，调用方一律 await 即可。
 */
export async function git(args: readonly string[], options: GitOptions): Promise<GitResult> {
  // 审查仅需列出关联工作树。严格匹配只读调用，其他 worktree 操作继续由工作区模块负责。
  const listing = options.reviewRead && args.length === 4 && args[0] === 'worktree' &&
    args[1] === 'list' && args[2] === '--porcelain' && args[3] === '-z';
  const checked = listing ? [...args] : checkArgs(args);
  if (options.reviewRead && !listing && !['rev-parse', 'diff', 'symbolic-ref', 'merge-base', 'ls-files', 'status'].includes(checked[0]!)
    && !(options.reviewIndex && checked.join(' ') === 'add -N -- .')) throw new GitError('unsafe-argument', '审查只允许读取仓库');
  return execute(checked, options);
}

/**
 * 只允许创建一个尚不存在的分支。空的期望值要求服务端在更新引用时仍找不到该分支，
 * 即使它恰好能快进也不能更新。调用者无法提供旧值、多个引用或其他推送参数。
 */
export async function pushNewBranch(cwd: string, remote: string, branch: string, head: string): Promise<GitResult> {
  if (!/^[\w][\w./-]*$/.test(remote) || !/^[\w][\w./-]*$/.test(branch) ||
      !/^(?:[\da-f]{40}|[\da-f]{64})$/.test(head)) {
    throw new GitError('unsafe-argument', '请选择一个远端、新分支与确切的源提交。');
  }
  const ref = 'refs/heads/' + branch;
  const checked = checkArgs(['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', '--', remote, head + ':' + ref]);
  checked.splice(1, 0, '--force-with-lease=' + ref + ':');
  return execute(checked, { cwd, timeoutMs: 90_000 });
}

function execute(checked: string[], options: GitOptions): Promise<GitResult> {
  const started = Date.now();
  return new Promise<GitResult>((resolvePromise, rejectPromise) => {
    execFile(
      options.gitPath ?? 'git',
      ['--no-pager', ...(options.reviewRead ? ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'] : []), ...checked],
      {
        cwd: options.cwd,
        env: {
          ...gitEnv(options.env),
          ...(options.reviewIndex ? { GIT_INDEX_FILE: options.reviewIndex } : {}),
          ...(options.reviewRead ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
        },
        encoding: 'utf8',
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        maxBuffer: options.maxOutputBytes ?? GIT_MAX_OUTPUT_BYTES,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ exitCode: 0, stdout, stderr, durationMs: Date.now() - started });
          return;
        }
        const exitCode = typeof error.code === 'number' ? error.code : null;
        if (error.code === 'ENOENT') {
          rejectPromise(new GitError('git-missing', '找不到 git 命令。请先安装 Git。'));
        } else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          rejectPromise(new GitError('output-too-large', 'git 的输出超过了上限，已中止。请缩小范围（比如指定路径）后重试。'));
        } else if (error.killed && exitCode === null) {
          rejectPromise(new GitError('git-timeout', `git ${checked[0]} 超过了 ${options.timeoutMs ?? GIT_TIMEOUT_MS} 毫秒，已中止。`));
        } else {
          const detail = redact(stderr.trim() || stdout.trim()).slice(0, 2000);
          rejectPromise(
            new GitError('git-failed', `git ${checked.join(' ')} 失败（退出码 ${exitCode ?? '未知'}）${detail ? `\n${detail}` : ''}`, exitCode),
          );
        }
      },
    );
  });
}

// ---------- 结构化的结果 ----------

export interface StatusFile {
  path: string;
  /** 原路径，仅重命名或复制时有。 */
  oldPath?: string;
  /** 暂存区的状态字母（M 修改、A 新增、D 删除、R 重命名、? 未跟踪、U 冲突、空格表示无变化）。 */
  index: string;
  /** 工作目录的状态字母。 */
  workTree: string;
  /** 两个阶段都没解决的合并冲突。 */
  conflicted: boolean;
}

export interface Status {
  branch: string | null;
  /** 上游分支，形如 origin/main。 */
  upstream: string | null;
  ahead: number;
  behind: number;
  files: StatusFile[];
  clean: boolean;
}

/** 文件清单里的一项。字段名与 `@marina/contracts` 的 `FileDiff` 一致（这里没有 diff 的内容）。 */
export interface DiffFile {
  path: string;
  /** 重命名或复制时的旧路径。 */
  oldPath?: string;
  status: 'added' | 'deleted' | 'modified' | 'renamed' | 'copied';
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface Diff {
  /** 统一 diff 的文本（不带颜色、不经外部 diff 程序）。 */
  text: string;
  files: DiffFile[];
}

export interface DiffOptions {
  /** 从哪个提交、分支或引用算起。 */
  base?: string;
  /** 到哪个提交为止。省略表示到工作目录，含未提交的改动。 */
  head?: string;
  /** 只看已暂存的改动。 */
  staged?: boolean;
  /** 取 base 与当前分支的合并基作为起点：看的是这条分支自己带来的全部改动。 */
  sinceMergeBase?: boolean;
  /** 只看这些路径。 */
  paths?: string[];
}

export type ForgeKind = 'github' | 'gitlab' | 'gitee' | 'bitbucket' | 'azure-devops' | 'forgejo' | 'other';

export interface ForgeRef {
  kind: ForgeKind;
  host: string;
  owner: string;
  repo: string;
  /** 仓库的网页地址。认不出来时为空字符串。 */
  webUrl: string;
  /** 去掉凭据、不带 .git 的地址。 */
  url: string;
}

export interface Remote {
  name: string;
  fetchUrl: string;
  forge: ForgeRef;
}

const FORGE_BY_HOST: ReadonlyArray<readonly [RegExp, ForgeKind]> = [
  [/(^|\.)github\.com$/i, 'github'],
  [/(^|\.)gitlab\.com$/i, 'gitlab'],
  [/(^|\.)gitee\.com$/i, 'gitee'],
  [/(^|\.)bitbucket\.org$/i, 'bitbucket'],
  [/(^|\.)dev\.azure\.com$/i, 'azure-devops'],
  [/(^|\.)codeberg\.org$/i, 'forgejo'],
];

/** 从一个远端地址里认出托管平台、所有者与仓库名。地址里的凭据不会被带出来。 */
export function detectForge(input: string): ForgeRef {
  const raw = String(input).trim();
  let host = '';
  let path = '';
  const ssh = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(raw);
  const http = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(raw);
  const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(raw);
  if (http) {
    host = (http[2] ?? '').toLowerCase();
    path = http[3] ?? '';
  } else if (ssh) {
    host = (ssh[1] ?? '').toLowerCase();
    path = ssh[2] ?? '';
  } else if (scp && !raw.includes('://')) {
    host = (scp[1] ?? '').toLowerCase();
    path = scp[2] ?? '';
  }
  path = path.replace(/\/+$/, '').replace(/\.git$/i, '');
  const segments = path.split('/').filter(Boolean);
  const repo = segments.at(-1) ?? '';
  const owner = segments.slice(0, -1).join('/');
  // 自建的 GitLab、Gitea 等改不了域名，只能按“其他”处理；它们仍然可以用通用的 Git 协议操作。
  const kind = FORGE_BY_HOST.find(([pattern]) => pattern.test(host))?.[1] ?? 'other';
  // 无论克隆地址是 SSH 还是 HTTPS，网页地址一律是 HTTPS。
  const url = host && path ? `https://${host}/${path}` : '';
  // Azure DevOps 的网页地址路径与仓库路径不是一回事，这里不给。
  const recognizable = repo !== '' && owner !== '' && kind !== 'azure-devops';
  return { kind, host, owner, repo, webUrl: recognizable ? url : '', url };
}

/** `git status --porcelain -z` 里一个条目的两个状态字母。 */
function parseStatusEntry(code: string, path: string): StatusFile {
  return {
    path,
    index: code[0] ?? ' ',
    workTree: code[1] ?? ' ',
    conflicted: ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(code),
  };
}

function parsePorcelain(output: string): Status {
  const parts = output.split('\0');
  const result: Status = { branch: null, upstream: null, ahead: 0, behind: 0, files: [], clean: true };
  let index = 0;
  if (parts[0]?.startsWith('## ')) {
    // 形如 “main...origin/main [ahead 1, behind 2]”；方括号里是逗号分隔的标志。
    const header = parts[0].slice(3);
    const [branch, tracking = ''] = header.split('...');
    result.branch = branch || null;
    if (tracking) {
      const [upstream, ...flags] = tracking.replace(/[[\],]/g, ' ').trim().split(/\s+/).filter(Boolean);
      result.upstream = upstream || null;
      for (let position = 0; position < flags.length; position += 1) {
        const name = flags[position];
        if (name === 'gone') result.upstream = null;
        if ((name === 'ahead' || name === 'behind') && flags[position + 1] !== undefined) {
          result[name === 'ahead' ? 'ahead' : 'behind'] = Number(flags[position + 1]);
          position += 1;
        }
      }
    }
    index = 1;
  }
  while (index < parts.length) {
    const entry = parts[index] ?? '';
    if (entry.length < 4) {
      index += 1;
      continue;
    }
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    const file = parseStatusEntry(code, path);
    // 重命名或复制时，原路径在下一个分段里。
    if (code[0] === 'R' || code[0] === 'C' || code[1] === 'R' || code[1] === 'C') {
      file.oldPath = parts[index + 1] ?? undefined;
      index += 2;
    } else {
      index += 1;
    }
    result.files.push(file);
  }
  result.clean = result.files.length === 0;
  return result;
}

/**
 * `git diff --numstat -z` 的输出。每条记录是“增 <制表符> 删 <制表符> 路径”，以空字符结尾；
 * 二进制文件的增删行数是 “-”。
 * 重命名或复制时路径字段为空，后面跟两个分段：**先旧路径，后新路径**（实测 git 2.x 的输出如此）。
 */
function parseNumstat(output: string): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const parts = output.split('\0');
  const counts = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  let index = 0;
  while (index < parts.length) {
    const record = parts[index] ?? '';
    index += 1;
    if (record === '') continue;
    const fields = record.split('\t');
    const added = fields[0] ?? '';
    const deleted = fields[1] ?? '';
    // 文件名里可能带制表符，所以第三个字段之后都算路径。
    let path = fields.slice(2).join('\t');
    if (path === '') {
      // 旧路径在前（下一个分段），新路径在后（再下一个分段）。清单按新路径记。
      path = parts[index + 1] ?? '';
      index += 2;
    }
    if (added === '' || path === '') continue;
    const binary = added === '-' || deleted === '-';
    counts.set(path, { additions: binary ? 0 : Number(added), deletions: binary ? 0 : Number(deleted), binary });
  }
  return counts;
}

const STATUS_LETTERS: Record<string, DiffFile['status']> = {
  A: 'added', D: 'deleted', M: 'modified', T: 'modified', U: 'modified', X: 'modified', B: 'modified',
  R: 'renamed', C: 'copied',
};

/**
 * `git diff --name-status -z --find-renames` 的输出：状态字母、路径，各占一个分段；
 * 重命名或复制时后面再跟一个分段。与 numstat 一样，**先旧路径，后新路径**。
 */
function parseNameStatus(output: string): Array<{ path: string; oldPath?: string; status: DiffFile['status'] }> {
  const parts = output.split('\0');
  const entries: Array<{ path: string; oldPath?: string; status: DiffFile['status'] }> = [];
  let index = 0;
  while (index < parts.length) {
    const letter = (parts[index] ?? '').trim();
    index += 1;
    if (letter === '') continue;
    const renamed = letter[0] === 'R' || letter[0] === 'C';
    const oldPath = parts[index] ?? '';
    const path = renamed ? (parts[index + 1] ?? '') : oldPath;
    index += renamed ? 2 : 1;
    if (!path) continue;
    entries.push({ path, oldPath: renamed ? oldPath : undefined, status: STATUS_LETTERS[letter[0] ?? ''] ?? 'modified' });
  }
  return entries;
}

/** 把增删行数与状态字母合成一份文件清单。 */
export function parseDiffFiles(numstatOutput: string, nameStatusOutput: string): DiffFile[] {
  const counts = parseNumstat(numstatOutput);
  return parseNameStatus(nameStatusOutput).map((entry) => {
    const count = counts.get(entry.path) ?? { additions: 0, deletions: 0, binary: false };
    return { ...entry, additions: count.additions, deletions: count.deletions, isBinary: count.binary };
  });
}

/** 一个本地仓库。所有操作都在它的工作目录里进行。 */
export class Repo {
  private readonly options: GitOptions;
  readonly root: string;

  constructor(root: string, options: Partial<GitOptions> = {}) {
    this.root = resolve(root);
    this.options = { ...options, cwd: this.root };
  }

  /** 打开一个目录里的仓库。目录在仓库的子目录里也行。 */
  static async open(dir: string, options: Partial<GitOptions> = {}): Promise<Repo> {
    let inside: string;
    try {
      inside = (await git(['rev-parse', '--show-toplevel'], { ...options, cwd: resolve(dir) })).stdout.trim();
    } catch (error) {
      if (error instanceof GitError && error.code === 'git-failed') {
        throw new GitError('not-a-repository', `${dir} 不在一个 Git 仓库里。`);
      }
      throw error;
    }
    if (!inside) throw new GitError('not-a-repository', `${dir} 不在一个 Git 仓库里。`);
    return new Repo(inside, options);
  }

  private run(args: string[]): Promise<GitResult> {
    return git(args, this.options);
  }

  /** 把一个路径限定在仓库里，返回相对仓库根目录的路径。 */
  inside(path: string): string {
    const absolute = resolve(this.root, path);
    const rel = relative(this.root, absolute);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new GitError('outside-repository', `路径 ${path} 不在仓库 ${this.root} 里。`);
    }
    return rel.split('\\').join('/');
  }

  async status(): Promise<Status> {
    return parsePorcelain((await this.run(['status', '--porcelain=v1', '--branch', '-z', '--untracked-files=all'])).stdout);
  }

  async currentBranch(): Promise<string | null> {
    const name = (await this.run(['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    return name === 'HEAD' ? null : name;
  }

  /** 当前提交的哈希。仓库里还没有提交时为 null。 */
  async head(): Promise<string | null> {
    try {
      return (await this.run(['rev-parse', '--verify', 'HEAD'])).stdout.trim() || null;
    } catch (error) {
      if (error instanceof GitError && error.code === 'git-failed') return null;
      throw error;
    }
  }

  async mergeBase(a: string, b: string): Promise<string> {
    return (await this.run(['merge-base', a, b])).stdout.trim();
  }

  /**
   * 查看改动（FR-REV-01：未提交改动、相对基准分支的全部改动、最近提交……）。
   * 什么都不指定时看的是“未提交改动”：相对最近一次提交，已暂存和未暂存的都算。
   */
  async diff(options: DiffOptions = {}): Promise<Diff> {
    const range: string[] = [];
    if (options.sinceMergeBase && options.base) {
      // 起点取合并基，终点默认是工作目录：这条分支自己带来的全部改动，含未提交的。
      const head = options.head ?? (await this.head());
      range.push(head ? await this.mergeBase(options.base, head) : options.base);
      if (options.head) range.push(options.head);
    } else {
      if (options.base) {
        range.push(options.base);
      } else if (!options.head && !options.staged) {
        // 还没有任何提交时，相对空树：所有文件都算新增。
        range.push((await this.head()) ?? EMPTY_TREE);
      }
      if (options.head) range.push(options.head);
    }
    const paths = (options.paths ?? []).map((path) => this.inside(path));
    const common = [...(options.staged ? ['--cached'] : []), ...range];
    const only = paths.length > 0 ? ['--', ...paths] : [];
    const text = (
      await this.run(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', ...common, ...only])
    ).stdout;
    const numstat = (await this.run(['diff', '--numstat', '-z', '--find-renames', ...common, ...only])).stdout;
    const nameStatus = (await this.run(['diff', '--name-status', '-z', '--find-renames', ...common, ...only])).stdout;
    return { text, files: parseDiffFiles(numstat, nameStatus) };
  }

  /** 暂存文件（FR-GIT-01）。只接受仓库内的路径。 */
  async stage(paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.run(['add', '--', ...paths.map((path) => this.inside(path))]);
  }

  /** 仅撤销所选路径的暂存。首个提交之前以空树为起点。 */
  async unstage(paths: readonly string[], head: string | null): Promise<void> {
    if (!paths.length) return;
    await this.run(['restore', '--staged', '--source=' + (head ?? EMPTY_TREE), '--',
      ...paths.map(path => ':(top,literal)' + path)]);
  }

  /**
   * 提交（FR-GIT-01）。用仓库自己配置的身份与钩子；不跳过钩子，不修改已有提交。
   * 身份没配置、钩子失败都会原样报错。
   */
  async commit(message: string, options: { all?: boolean } = {}): Promise<string> {
    if (!message.trim()) throw new GitError('unsafe-argument', '提交说明不能为空。');
    await this.run(['commit', '--message', message, ...(options.all ? ['--all'] : [])]);
    return (await this.head()) ?? '';
  }

  /** 推送（FR-GIT-01）。不强推。 */
  async push(options: { remote?: string; branch?: string; setUpstream?: boolean } = {}): Promise<void> {
    const remote = options.remote ?? 'origin';
    const branch = options.branch ?? (await this.currentBranch());
    if (!branch) throw new GitError('git-failed', '当前不在任何分支上（游离头指针），没有可推送的分支。');
    await this.run([
      'push',
      ...(options.setUpstream === false ? [] : ['--set-upstream']),
      remote,
      await this.validateRefName(branch),
    ]);
  }

  /** 校验一个分支名是否合法，返回它本身。 */
  async validateRefName(name: string): Promise<string> {
    if (!name || name.startsWith('-')) throw new GitError('unsafe-argument', `非法的分支名：${name}`);
    await this.run(['check-ref-format', '--branch', name]);
    return name;
  }

  async createBranch(name: string, options: { from?: string; checkout?: boolean } = {}): Promise<void> {
    const valid = await this.validateRefName(name);
    if (options.checkout === false) {
      await this.run(['branch', valid, ...(options.from ? [options.from] : [])]);
      return;
    }
    await this.run(['switch', '--create', valid, ...(options.from ? [options.from] : [])]);
  }

  async listBranches(): Promise<Array<{ name: string; current: boolean; remote: boolean }>> {
    const output = (await this.run(['branch', '--list', '--all', '--format=%(HEAD)%09%(refname)'])).stdout;
    return output
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [head, refname = ''] = line.split('\t');
        const remote = refname.startsWith('refs/remotes/');
        const name = remote ? refname.slice('refs/remotes/'.length) : refname.replace(/^refs\/heads\//, '');
        return { name, current: head === '*', remote };
      })
      .filter((item) => item.name);
  }

  /** 远端列表。地址里的凭据不会带出来。 */
  async remotes(): Promise<Remote[]> {
    const output = (await this.run(['remote', '-v'])).stdout;
    const remotes = new Map<string, string>();
    for (const line of output.split('\n')) {
      const match = /^(\S+)\s+(.+?)\s+\((fetch|push)\)$/.exec(line.trim());
      if (!match?.[1] || !match[2]) continue;
      if (match[3] === 'fetch' && !remotes.has(match[1])) remotes.set(match[1], match[2]);
    }
    return [...remotes.entries()].map(([name, fetchUrl]) => {
      const forge = detectForge(fetchUrl);
      return { name, fetchUrl: forge.url || redact(fetchUrl), forge };
    });
  }
}
