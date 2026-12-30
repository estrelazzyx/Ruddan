/**
 * 工作树（FR-WS-01、02、03、04、11）：线程可以在自己的工作树里干活，互不干扰。
 * 这里只做创建、初始化、安装、清理和占用统计，记录在工作区模块自己的表里。
 * git 的调用全部走 git.ts；项目的安装命令必须经人批准确切文本后才执行，且每次执行前重新校验。
 */
import { spawn } from 'node:child_process';
import { worktreeSlug } from '@marina/contracts';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { opendir, lstat } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Db } from '../db.ts';
import { findOnPath } from '../discover.ts';
import type { CaptureResult } from './checkpoints.ts';
import { loadProjectConfig, projectCommandApproval, type ApprovalStatus, type ProjectConfig } from './config.ts';
import { canonicalProjectRoot } from './project-root.ts';
import { interruptedMessage, resolveBeforeClose } from './install-lifecycle.ts';
import { describe, writeIn } from './db-util.ts';
import { listActiveHooks, repositoryTop, runGit } from './git.ts';
import { checkoutKey, resolveMergeRef } from './checkout.ts';

export type InstallStatus = 'not-needed' | 'pending-approval' | 'pending' | 'running' | 'done' | 'failed' | 'interrupted';

export interface WorktreeRecord {
  id: string;
  threadId: string;
  projectRoot: string;
  path: string;
  branch: string;
  /** 配置里写的起点。 */
  baseRef: string | null;
  /** 创建时解析出的完整分支名。旧记录或从独立提交创建时可能没有。 */
  mergeRef: string | null;
  checkoutKey: string | null;
  /** 建工作树时分支所在的提交。仓库还没有任何提交时为 null。 */
  baseCommit: string | null;
  createdAt: number;
  archivedAt: number | null;
  removedAt: number | null;
  installStatus: InstallStatus;
  /** 安装命令输出的末尾一截，失败时给人看。 */
  installLog: string | null;
  /** 工作区已经准备好，可以启动智能体。 */
  ready: boolean;
}

export type InitStepStatus = 'done' | 'skipped' | 'pending' | 'pending-approval';

/** 创建工作树时做了哪些事，给界面显示“正在链接”“正在安装”用。 */
export interface InitStep {
  step: 'worktree' | 'shared' | 'copy' | 'install';
  name: string | null;
  status: InitStepStatus;
  detail: string | null;
}

export type CreateErrorCode =
  | 'not-a-repository'
  | 'not-repository-root'
  | 'hook-needs-approval'
  | 'bad-start-point'
  | 'budget-exceeded'
  | 'git-failed';

export type CreateWorktreeResult =
  | { ok: true; worktree: WorktreeRecord; steps: InitStep[]; warnings: string[] }
  | { ok: false; code: CreateErrorCode; message: string; hookFiles?: string[] };

export interface CreateWorktreeInput {
  threadId: string;
  /** 仓库的根目录。 */
  repoRoot: string;
  config: ProjectConfig;
  /** 用来给分支和目录起名，可以是对话标题。 */
  title?: string | null;
  /** 人已经确认过会触发的 post-checkout hook。 */
  allowHooks?: boolean;
  /** 竞速时从同一已解析提交新建，保留原始基准分支用于后续合并判断。 */
  raceBase?: { ref: string; commit: string };
  at: number;
  id?: string;
}

interface WorktreeRow {
  id: string;
  thread_id: string;
  project_root: string;
  path: string;
  branch: string;
  base_ref: string | null;
  merge_ref: string | null;
  checkout_key: string | null;
  base_commit: string | null;
  created_at: number;
  archived_at: number | null;
  removed_at: number | null;
  install_status: InstallStatus;
  install_log: string | null;
  ready: number;
}

const SELECT = 'SELECT * FROM worktrees';

function toRecord(row: WorktreeRow): WorktreeRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    projectRoot: row.project_root,
    path: row.path,
    branch: row.branch,
    baseRef: row.base_ref,
    mergeRef: row.merge_ref,
    checkoutKey: row.checkout_key,
    baseCommit: row.base_commit,
    createdAt: row.created_at,
    archivedAt: row.archived_at,
    removedAt: row.removed_at,
    installStatus: row.install_status,
    installLog: row.install_log,
    ready: row.ready === 1,
  };
}

/** 线程当前在用的工作树；已经移除的不算。 */
export function getWorktree(db: Db, threadId: string): WorktreeRecord | null {
  const row = db.raw.prepare(`${SELECT} WHERE thread_id = ? AND removed_at IS NULL`).get(threadId) as WorktreeRow | undefined;
  return row === undefined ? null : toRecord(row);
}

export function listWorktrees(
  db: Db,
  options: { projectRoot?: string; includeRemoved?: boolean } = {},
): WorktreeRecord[] {
  const clauses: string[] = [];
  const args: string[] = [];
  if (options.projectRoot !== undefined) {
    clauses.push('project_root = ?');
    args.push(options.projectRoot);
  }
  if (options.includeRemoved !== true) clauses.push('removed_at IS NULL');
  const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
  const rows = db.raw.prepare(`${SELECT}${where} ORDER BY created_at, id`).all(...args) as unknown as WorktreeRow[];
  return rows.map(toRecord);
}

/** 线程归档的时刻。“保留 N 天”从这时算起（FR-WS-03）。 */
export function markWorktreeArchived(db: Db, threadId: string, at: number): void {
  writeIn(db, () => {
    db.raw.prepare('UPDATE worktrees SET archived_at = COALESCE(archived_at, ?) WHERE thread_id = ? AND removed_at IS NULL').run(at, threadId);
  });
}

type Budget = { maxEntries: number; maxBytes: number };
type Used = { entries: number; bytes: number };

class BudgetExceeded extends Error {
  constructor(budget: Budget, used: Used) {
    super(
      `要复制的内容超过了预算：已用到 ${used.entries} 个条目、${used.bytes} 字节，预算是 ${budget.maxEntries} 个条目、${budget.maxBytes} 字节。`,
    );
    this.name = 'BudgetExceeded';
  }
}

function realpathOf(dir: string): string {
  return realpathSync(dir);
}

type Located = { kind: 'inside'; path: string } | { kind: 'missing' } | { kind: 'outside' };

/** 项目里的一个相对路径，解析后必须真的还在项目目录里面。不存在、或经符号链接指到了外面，都不带进来。 */
function locate(projectRoot: string, relativePath: string): Located {
  const target = resolve(projectRoot, relativePath);
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = realpathOf(projectRoot);
    realTarget = realpathOf(target);
  } catch {
    return { kind: 'missing' };
  }
  return realTarget === realRoot || realTarget.startsWith(realRoot + sep)
    ? { kind: 'inside', path: target }
    : { kind: 'outside' };
}

function copyEntry(source: string, target: string, budget: Budget, used: Used): void {
  const stat = lstatSync(source);
  // 不跟着符号链接走：链接原样复制，复制范围不会跑出项目目录。
  if (stat.isSymbolicLink()) {
    symlinkSync(readlinkSync(source), target);
    return;
  }
  if (stat.isDirectory()) {
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(source).sort()) copyEntry(join(source, name), join(target, name), budget, used);
    return;
  }
  if (!stat.isFile()) return;
  used.entries += 1;
  used.bytes += stat.size;
  if (used.entries > budget.maxEntries || used.bytes > budget.maxBytes) throw new BudgetExceeded(budget, used);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

function skip(step: InitStep['step'], name: string, detail: string): InitStep {
  return { step, name, status: 'skipped', detail };
}

function unavailable(step: InitStep['step'], name: string, found: Located): InitStep {
  return skip(step, name, found.kind === 'outside' ? '它经符号链接指到了项目外面，没有带进来' : '项目里没有这个目录或文件');
}

/** 共享目录：按配置链接或复制进新工作树（FR-WS-11）。 */
function shareDirectory(
  projectRoot: string,
  worktreePath: string,
  name: string,
  setup: 'link' | 'copy',
  budget: Budget,
  used: Used,
): InitStep {
  const found = locate(projectRoot, name);
  if (found.kind !== 'inside') return unavailable('shared', name, found);
  const target = join(worktreePath, name);
  if (existsSync(target)) return skip('shared', name, '新工作树里已经有同名的内容，没有覆盖');
  mkdirSync(dirname(target), { recursive: true });
  if (setup === 'link') {
    symlinkSync(found.path, target, 'dir');
    return { step: 'shared', name, status: 'done', detail: '链接到项目里的同名目录' };
  }
  copyEntry(found.path, target, budget, used);
  return { step: 'shared', name, status: 'done', detail: '从项目里复制' };
}

/** 被忽略的文件或目录：复制一份进新工作树（FR-WS-11）。 */
function copyIgnoredEntry(projectRoot: string, worktreePath: string, name: string, budget: Budget, used: Used): InitStep {
  const found = locate(projectRoot, name);
  if (found.kind !== 'inside') return unavailable('copy', name, found);
  const target = join(worktreePath, name);
  if (existsSync(target)) return skip('copy', name, '新工作树里已经有同名的内容，没有覆盖');
  mkdirSync(dirname(target), { recursive: true });
  copyEntry(found.path, target, budget, used);
  return { step: 'copy', name, status: 'done', detail: null };
}

/** 分支名和目录名：标题转成的小写片段加一小段随机后缀，撞名就换一个。 */
function pickNames(top: string, config: ProjectConfig, title: string | null): { branch: string; path: string } {
  const slug = worktreeSlug(title ?? '');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const suffix = randomUUID().slice(0, 6);
    const branch = `${config.worktree.branchPrefix}${slug}-${suffix}`;
    const path = join(config.worktree.dir, `${slug}-${suffix}`);
    const taken = runGit(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { okCodes: [1] }).trim() !== '';
    if (!taken && !existsSync(path)) return { branch, path };
  }
  throw new Error('反复撞名，没能给工作树起一个没用过的名字');
}

/** 初始化失败时把这个半成品撤掉：目录和分支都是这一次调用才产生的，不涉及用户的东西。 */
function discard(top: string, path: string, branch: string): void {
  try {
    runGit(top, ['worktree', 'remove', '--force', path]);
  } catch {
    // 尽力而为
  }
  try {
    runGit(top, ['branch', '-D', branch]);
  } catch {
    // 尽力而为
  }
}

/** 给线程建一个独立的工作树（FR-WS-01、02、11）。 */
export function createWorktree(db: Db, input: CreateWorktreeInput): CreateWorktreeResult {
  if (!isAbsolute(input.repoRoot) || !existsSync(input.repoRoot)) {
    return { ok: false, code: 'not-a-repository', message: `项目目录不存在：${input.repoRoot}` };
  }
  let top: string;
  try {
    top = repositoryTop(input.repoRoot);
  } catch {
    return { ok: false, code: 'not-a-repository', message: `这个目录不是 Git 工作树：${input.repoRoot}` };
  }
  if (realpathOf(top) !== realpathOf(input.repoRoot)) {
    return { ok: false, code: 'not-repository-root', message: `要传仓库的根目录（${top}），不能是它的子目录` };
  }

  // git worktree add 会触发 post-checkout hook。它可能来自项目内容，要先经人确认（FR-WS-08）。
  const hooks = listActiveHooks(top, ['post-checkout']);
  if (hooks.length > 0 && input.allowHooks !== true) {
    return {
      ok: false,
      code: 'hook-needs-approval',
      message: '创建工作树会触发项目的 post-checkout hook，需要人先确认它的内容。',
      hookFiles: hooks,
    };
  }

  const names = pickNames(top, input.config, input.title ?? null);
  const start = input.raceBase?.ref ?? input.config.worktree.from;
  const mergeRef = resolveMergeRef(top, start);
  if (!input.raceBase && start !== null && runGit(top, ['rev-parse', '--verify', '--quiet', `${start}^{commit}`], { okCodes: [1] }).trim() === '') {
    return { ok: false, code: 'bad-start-point', message: `找不到工作树的起点“${start}”` };
  }

  mkdirSync(dirname(names.path), { recursive: true });
  try {
    const args = ['worktree', 'add', '-b', names.branch, names.path];
    if (input.raceBase) args.push(input.raceBase.commit);
    else if (start !== null) args.push(start);
    runGit(top, args, { timeoutMs: 300_000 });
  } catch (error) {
    return { ok: false, code: 'git-failed', message: describe(error) };
  }

  const steps: InitStep[] = [{ step: 'worktree', name: null, status: 'done', detail: names.branch }];
  const warnings = [...input.config.warnings];
  const budget = { ...input.config.worktree.budget };
  const used: Used = { entries: 0, bytes: 0 };
  try {
    if (input.config.worktree.setup !== 'none') {
      for (const name of input.config.worktree.shared) {
        steps.push(shareDirectory(input.repoRoot, names.path, name, input.config.worktree.setup, budget, used));
      }
    }
    for (const name of input.config.worktree.copyIgnored) {
      steps.push(copyIgnoredEntry(input.repoRoot, names.path, name, budget, used));
    }
  } catch (error) {
    // 没初始化成功的工作树不能用：撤掉，不留半成品。
    discard(top, names.path, names.branch);
    return { ok: false, code: error instanceof BudgetExceeded ? 'budget-exceeded' : 'git-failed', message: describe(error) };
  }

  const install = input.config.install;
  const approval: ApprovalStatus =
    install === null ? { approved: false } : projectCommandApproval(db, { projectRoot: input.repoRoot, kind: 'install', command: install });
  const installStatus: InstallStatus = install === null ? 'not-needed' : approval.approved ? 'pending' : 'pending-approval';
  steps.push({
    step: 'install',
    name: install === null ? null : install.join(' '),
    status: install === null ? 'skipped' : approval.approved ? 'pending' : 'pending-approval',
    detail: null,
  });

  const id = input.id ?? randomUUID();
  const baseCommit = runGit(top, ['rev-parse', '--verify', '--quiet', `${names.branch}^{commit}`], { okCodes: [1] }).trim();
  const worktree = writeIn(db, () => {
    db.raw
      .prepare(
        `INSERT INTO worktrees (id, thread_id, project_root, path, branch, base_ref, base_commit, created_at, install_status, ready,
          merge_ref, checkout_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.threadId,
        input.repoRoot,
        names.path,
        names.branch,
        start,
        baseCommit === '' ? null : baseCommit,
        input.at,
        installStatus,
        installStatus === 'not-needed' ? 1 : 0,
        mergeRef,
        checkoutKey(names.path),
      );
    const row = db.raw.prepare(`${SELECT} WHERE id = ?`).get(id) as unknown as WorktreeRow | undefined;
    if (row === undefined) throw new Error(`工作树记录没有写进去：${id}`);
    return toRecord(row);
  });
  return { ok: true, worktree, steps, warnings };
}

// ---------- 安装 ----------

/** 安装命令的子进程。只用到这几样，测试里可以换成假的。 */
export interface InstallProcess {
  pid?: number | undefined;
  stdout: Readable;
  stderr: Readable;
  once(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface RunInstallOptions {
  signal?: AbortSignal;
  /** 把程序名解析成可执行文件的路径。省略时在服务进程的 PATH 里找。 */
  resolveProgram?: (program: string) => Promise<string | null>;
  /** 额外传给安装命令的环境变量。默认只给 PATH、HOME 等几个，服务端手里的密钥不会传进去。 */
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  spawn?: (command: string[], cwd: string, env: NodeJS.ProcessEnv) => InstallProcess;
}

export type RunInstallResult =
  | { ok: true; skipped: boolean; worktree: WorktreeRecord }
  | {
      ok: false;
      code: 'not-found' | 'not-approved' | 'config-invalid' | 'already-running' | 'program-not-found' | 'exit' | 'timeout' | 'spawn-failed' | 'interrupted';
      message: string;
      command?: string[];
      worktree?: WorktreeRecord;
    };

const INSTALL_ENV = ['PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL'] as const;
const DEFAULT_INSTALL_TIMEOUT_MS = 20 * 60_000;

function spawnInstall(command: string[], cwd: string, env: NodeJS.ProcessEnv): InstallProcess {
  const group = process.platform !== 'win32';
  const child = spawn(command[0] ?? '', command.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: group });
  return {
    stdout: child.stdout, stderr: child.stderr, pid: child.pid,
    once: child.once.bind(child),
    kill(signal) {
      // 只对本次 spawn 建立的独立进程组操作，避免安装程序派生的子进程继续占住管道。
      if (group && child.pid && child.pid > 1) {
        try { return process.kill(-child.pid, signal ?? 'SIGKILL'); }
        catch { /* 若进程组已退出，继续检查子进程句柄。 */ }
      }
      return child.kill(signal);
    },
  };
}

function tailCollector(size: number): { push: (chunk: Buffer | string) => void; text: () => string } {
  const chunks: Buffer[] = [];
  let total = 0;
  return {
    push: (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buffer);
      total += buffer.length;
      while (total > size && chunks.length > 1) {
        const first = chunks.shift();
        if (first !== undefined) total -= first.length;
      }
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

interface RunOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: Error | null;
  timedOut: boolean;
  output: string;
}

function waitForExit(child: InstallProcess, timeoutMs: number, shutdown?: AbortSignal): Promise<RunOutcome> {
  return new Promise((done) => {
    const out = tailCollector(4096);
    const err = tailCollector(4096);
    child.stdout.on('data', out.push);
    child.stderr.on('data', err.push);
    let settled = false;
    let timedOut = false;
    let error: Error | null = null;
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      shutdown?.removeEventListener('abort', stop);
      done({ code, signal, error, timedOut, output: [out.text(), err.text()].filter((part) => part !== '').join('\n') });
    };
    const stop = () => {
      if (settled) return;
      try { child.kill('SIGKILL'); } catch { /* 保留中断结果 */ }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    child.once('error', (problem: Error) => {
      error = problem;
      finish(null, null);
    });
    child.once('close', (code, signal) => finish(code, signal));
    shutdown?.addEventListener('abort', stop, { once: true });
    if (shutdown?.aborted) stop();
  });
}

function setInstall(db: Db, before: WorktreeRecord, status: InstallStatus, log: string | null): WorktreeRecord {
  const { threadId } = before;
  return writeIn(db, () => {
    db.raw
      .prepare('UPDATE worktrees SET install_status = ?, install_log = COALESCE(?, install_log), ready = ?, ' +
        'install_host_pid = NULL, install_child_pid = NULL WHERE thread_id = ? AND id = ? AND removed_at IS NULL')
      .run(status, log, status === 'not-needed' || status === 'done' ? 1 : 0, threadId, before.id);
    const record = getWorktree(db, threadId);
    if (record?.id !== before.id) throw new Error(`工作树已经不在了：${threadId}`);
    return record;
  });
}

/**
 * 执行项目的安装命令（FR-WS-11）。做完之前工作树不算就绪，智能体不能启动。
 * 每次执行前都重新读一遍 marina.json：批准之后命令变了，就不再算批准（FR-WS-08）。
 */
export async function runInstall(db: Db, threadId: string, options: RunInstallOptions = {}): Promise<RunInstallResult> {
  const before = getWorktree(db, threadId);
  if (before === null) return { ok: false, code: 'not-found', message: '这个线程没有工作树' };
  if (before.installStatus === 'not-needed' || before.installStatus === 'done') {
    return { ok: true, skipped: true, worktree: before };
  }
  if (before.installStatus === 'running') {
    return { ok: false, code: 'already-running', message: '安装命令正在运行', worktree: before };
  }

  const gone = (): RunInstallResult => ({ ok: false, code: 'not-found', message: '安装期间工作树已被移除或替换' });
  const interrupted = (): RunInstallResult => {
    if (getWorktree(db, threadId)?.id !== before.id) return gone();
    return { ok: false, code: 'interrupted', message: interruptedMessage,
      worktree: setInstall(db, before, 'interrupted', interruptedMessage) };
  };
  if (options.signal?.aborted) return interrupted();
  const failBeforeStart = (code: 'config-invalid' | 'spawn-failed' | 'program-not-found', message: string): RunInstallResult => {
    if (getWorktree(db, threadId)?.id !== before.id) return gone();
    return { ok: false, code, message, worktree: setInstall(db, before, 'failed', message) };
  };
  const root = canonicalProjectRoot(before.projectRoot);
  const unavailable = (tree: WorktreeRecord) =>
    tree.archivedAt !== null || !tree.checkoutKey || tree.checkoutKey !== before.checkoutKey ||
    tree.path !== before.path || checkoutKey(tree.path) !== before.checkoutKey ||
    tree.projectRoot !== before.projectRoot || canonicalProjectRoot(tree.projectRoot) !== root;
  const wrongDirectory = '工作树已归档或目录已更换，安装命令没有执行';
  if (unavailable(before)) return failBeforeStart('config-invalid', wrongDirectory);
  const loaded = loadProjectConfig(before.projectRoot);
  if (!loaded.ok) return failBeforeStart('config-invalid', 'marina.json 有问题，安装命令没有执行：' + loaded.errors.join('；'));
  const command = loaded.config.install;
  if (command === null) return { ok: true, skipped: true, worktree: setInstall(db, before, 'not-needed', null) };
  const approved = () => projectCommandApproval(db, { projectRoot: before.projectRoot, kind: 'install', command }).approved;
  const pending = (): RunInstallResult => ({
    ok: false, code: 'not-approved', message: '安装命令还没有经过人批准，没有执行',
    command, worktree: setInstall(db, before, 'pending-approval', null),
  });
  if (!approved()) return pending();

  // 查找登录 shell 的 PATH 可能需要等待。先占用工作树，避免重复启动或被清理。
  const claimed = writeIn(db, () => db.raw.prepare(
    "UPDATE worktrees SET install_status = 'running', install_host_pid = ?, install_child_pid = NULL " +
    "WHERE id = ? AND thread_id = ? AND ready = 0 AND install_status <> 'running' AND removed_at IS NULL AND archived_at IS NULL"
  ).run(process.pid, before.id, threadId).changes === 1);
  if (!claimed) return { ok: false, code: 'already-running', message: '安装状态已改变，请刷新工作树' };
  const program = command[0] ?? '';
  let resolved: string | null;
  try {
    resolved = options.resolveProgram === undefined ? findOnPath(program, process.env.PATH)
      : await resolveBeforeClose(options.resolveProgram(program), options.signal);
  } catch (error) {
    return failBeforeStart('spawn-failed', '无法查找安装程序：' + describe(error));
  }

  // 等待期间配置、批准或目录可能发生变化。最后一次核对到 spawn 之间不再让出事件循环。
  const running = getWorktree(db, threadId);
  if (!running || running.id !== before.id || running.installStatus !== 'running') return gone();
  if (options.signal?.aborted) return interrupted();
  if (unavailable(running)) return failBeforeStart('config-invalid', wrongDirectory);
  const current = loadProjectConfig(running.projectRoot);
  if (!current.ok || JSON.stringify(current.config.install) !== JSON.stringify(command)) {
    return failBeforeStart('config-invalid', '项目安装命令已更改，未执行，请重新核对 marina.json');
  }
  if (!approved()) return pending();
  if (resolved === null) return failBeforeStart('program-not-found', '找不到安装命令要运行的程序“' + program + '”');

  const env: NodeJS.ProcessEnv = { CI: '1' };
  for (const key of INSTALL_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, options.env ?? {});
  let child: InstallProcess;
  try {
    child = (options.spawn ?? spawnInstall)([resolved, ...command.slice(1)], running.path, env);
  } catch (error) {
    return failBeforeStart('spawn-failed', '安装命令没能启动：' + describe(error));
  }
  const untracked = new AbortController();
  const stop = options.signal ? AbortSignal.any([options.signal, untracked.signal]) : untracked.signal;
  const completion = waitForExit(child, options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS, stop);
  const pid = child.pid;
  if (pid !== undefined) {
    // 子进程已启动。只有登记成功后才能让它继续，否则必须先等它退出再释放工作树。
    try {
      const recorded = writeIn(db, () => db.raw.prepare(
        "UPDATE worktrees SET install_child_pid = ? WHERE id = ? AND install_status = 'running' " +
        "AND install_host_pid = ? AND removed_at IS NULL"
      ).run(pid, running.id, process.pid).changes === 1);
      if (!recorded) {
        untracked.abort();
        await completion;
        return gone();
      }
    } catch (error) {
      untracked.abort();
      await completion;
      return failBeforeStart('spawn-failed', '无法记录安装进程，已停止安装：' + describe(error));
    }
  }
  const outcome = await completion;
  if (options.signal?.aborted) return interrupted();
  const log = outcome.output === '' ? null : outcome.output.slice(-8192);

  // 命令运行期间工作树可能已经被移除；这时结果没有地方可记，如实返回。
  const fail = (code: 'exit' | 'timeout' | 'spawn-failed', note: string): RunInstallResult => {
    const message = log === null ? note : `${note}\n${log}`;
    try {
      return { ok: false, code, message, command, worktree: setInstall(db, before, 'failed', message) };
    } catch {
      return gone();
    }
  };
  if (outcome.timedOut) return fail('timeout', '安装命令超时，已经结束它');
  if (outcome.error !== null) return fail('spawn-failed', `安装命令没能启动：${outcome.error.message}`);
  if (outcome.code !== 0) {
    const how = outcome.signal === null ? `退出码 ${outcome.code ?? '未知'}` : `被信号 ${outcome.signal} 结束`;
    return fail('exit', `安装命令没有成功（${how}）`);
  }
  const finished = getWorktree(db, threadId);
  if (!finished || finished.id !== running.id) return gone();
  if (unavailable(finished)) return failBeforeStart('config-invalid', '安装期间工作树已归档或目录已更换，智能体没有启动');
  try {
    return { ok: true, skipped: false, worktree: setInstall(db, before, 'done', log) };
  } catch {
    return gone();
  }
}

// ---------- 清理与占用 ----------

export type RemoveResult =
  | { ok: true; alreadyRemoved: boolean; worktree: WorktreeRecord | null }
  | { ok: false; code: 'not-found' | 'preserve-failed' | 'git-failed'; message: string };

/**
 * 移除线程的工作树（FR-WS-03）。分支保留。
 * 调用方可以传 preserve：删除之前把工作树里还没存下的改动存成检查点，存不下就不删。
 */
export async function removeWorktree(
  db: Db,
  threadId: string,
  options: { at: number; preserve?: () => CaptureResult | Promise<CaptureResult> },
): Promise<RemoveResult> {
  const record = getWorktree(db, threadId);
  if (record === null) {
    const row = db.raw
      .prepare(`${SELECT} WHERE thread_id = ? AND removed_at IS NOT NULL ORDER BY created_at DESC LIMIT 1`)
      .get(threadId) as WorktreeRow | undefined;
    return row === undefined
      ? { ok: false, code: 'not-found', message: '这个线程没有工作树' }
      : { ok: true, alreadyRemoved: true, worktree: toRecord(row) };
  }
  if (existsSync(record.path) && options.preserve !== undefined) {
    const saved = await options.preserve();
    if (!saved.ok) {
      return { ok: false, code: 'preserve-failed', message: `没能把工作树里的改动另存为检查点，所以没有删除：${saved.message}` };
    }
  }
  if (existsSync(record.path)) {
    try {
      runGit(record.projectRoot, ['worktree', 'remove', '--force', record.path], { timeoutMs: 300_000 });
    } catch (error) {
      if (existsSync(record.path)) {
        return { ok: false, code: 'git-failed', message: `没能移除工作树（分支 ${record.branch} 保留着）：${describe(error)}` };
      }
    }
  }
  try {
    runGit(record.projectRoot, ['worktree', 'prune']);
  } catch {
    // 仓库本身已经不在了，没有登记信息可清理
  }
  const removed = writeIn(db, () => {
    db.raw
      .prepare('UPDATE worktrees SET removed_at = ?, ready = 0 WHERE thread_id = ? AND removed_at IS NULL')
      .run(options.at, threadId);
    const row = db.raw
      .prepare(`${SELECT} WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(threadId) as WorktreeRow | undefined;
    return row === undefined ? null : toRecord(row);
  });
  return { ok: true, alreadyRemoved: false, worktree: removed };
}

export type CleanupPolicy = { mode: 'ask' } | { mode: 'autoOnMerge' } | { mode: 'keepFor'; days: number };
export const DEFAULT_CLEANUP_POLICY: CleanupPolicy = { mode: 'ask' };
export type CleanupDecision = 'ask' | 'delete' | 'keep';

/** 线程归档或删除时怎么处理它的工作树（FR-WS-03）：默认询问；可配置“合并后自动删除”或“保留 N 天”。 */
export function planWorktreeCleanup(
  policy: CleanupPolicy,
  record: Pick<WorktreeRecord, 'archivedAt'>,
  context: { merged: boolean; now: number },
): CleanupDecision {
  switch (policy.mode) {
    case 'ask':
      return 'ask';
    case 'autoOnMerge':
      return context.merged ? 'delete' : 'keep';
    case 'keepFor':
      return record.archivedAt !== null && context.now - record.archivedAt >= policy.days * 86_400_000 ? 'delete' : 'keep';
  }
}

/** 仅以创建时记录的基准分支为准，不能用用户此刻检出的分支替代它。 */
export function isBranchMerged(record: Pick<WorktreeRecord, 'projectRoot' | 'branch' | 'baseCommit' | 'mergeRef'>): boolean {
  const { projectRoot, branch, baseCommit, mergeRef } = record;
  if (!baseCommit || !mergeRef || mergeRef === 'refs/heads/' + branch) return false;
  try {
    const tip = runGit(projectRoot, ['rev-parse', '--verify', '--end-of-options', 'refs/heads/' + branch + '^{commit}']).trim();
    if (tip === baseCommit) return false;
    runGit(projectRoot, ['merge-base', '--is-ancestor', baseCommit, tip]);
    runGit(projectRoot, ['merge-base', '--is-ancestor', tip, mergeRef]);
    return true;
  } catch { return false; }
}

export interface DiskUsage {
  bytes: number;
  entries: number;
  /** 条目太多，数到上限就停了；这时 bytes 只是下限。 */
  truncated: boolean;
}

/** 一个目录占多少磁盘（FR-WS-04）。链接到别处的目录不展开：共享目录的占用不算在每个工作树头上。 */
export async function diskUsage(root: string, options: { maxEntries?: number } = {}): Promise<DiskUsage> {
  const maxEntries = options.maxEntries ?? 200_000;
  const usage: DiskUsage = { bytes: 0, entries: 0, truncated: false };
  const walk = async (dir: string): Promise<void> => {
    const handle = await opendir(dir);
    for await (const entry of handle) {
      // 仓库自己的登记信息（.git 目录，或链接工作树里的 .git 文件）不算工作区占用的空间。
      if (dir === root && entry.name === '.git') continue;
      if (usage.entries >= maxEntries) {
        usage.truncated = true;
        return;
      }
      usage.entries += 1;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      try {
        const stat = await lstat(full);
        if (stat.isFile()) usage.bytes += stat.size;
      } catch {
        // 文件刚好被删了
      }
    }
  };
  try {
    await walk(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return usage;
}
