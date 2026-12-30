/** 测试共用的小工具：临时仓库、临时数据库。只在测试里用。 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Db } from '../db.ts';

const ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? '',
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

/** 在测试里直接调 git，不经过被测代码。 */
export function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' });
}

export interface Scratch {
  dir: string;
  cleanup(): void;
}

/** 一个临时目录，cleanup() 时整个删掉。 */
export function scratch(prefix: string): Scratch {
  const dir = mkdtempSync(join(tmpdir(), `marina-${prefix}-`));
  // Chrome 主进程退出后，网络子进程仍可能在临时配置目录写入最后一份状态。
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) };
}

/** 一个带一次提交的临时仓库，返回它的路径。它建在 dir 里面，由调用方清理。 */
export function makeRepo(dir: string, name = 'repo'): string {
  const repo = join(dir, name);
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  write(join(repo, 'README.md'), 'hello\n');
  write(join(repo, '.gitignore'), 'node_modules/\n');
  write(join(repo, 'src/a.js'), 'console.log(1)\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

/** 打开（或重新打开）某个目录里的数据库。 */
export function openDb(dir: string): Db {
  return new Db(join(dir, 'marina.db'));
}

export function status(repo: string): string {
  return git(repo, ['status', '--porcelain']);
}

export function write(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

export function fileJoin(...parts: string[]): string {
  return join(...parts);
}
