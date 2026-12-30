import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { Checkpoint } from './checkpoints.ts';
import { checkoutKey } from './checkout.ts';
import { runCheckoutGit, runGit, type RunGitOptions } from './git.ts';

export const stamp = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const names = (value: string) => value.split('\0').filter(Boolean);
const blockedStates = ['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
  'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START'];

export function restoreIdentity(root: string): string | null {
  try {
    const dir = lstatSync(root, { bigint: true });
    const git = lstatSync(join(root, '.git'), { bigint: true });
    if (!dir.isDirectory()) return null;
    if (git.isFile()) return checkoutKey(root);
    if (!git.isDirectory()) return null;
    return stamp(realpathSync(root), ...[dir, git].map(s => [String(s.dev), String(s.ino), String(s.birthtimeNs)]));
  } catch { return null; }
}

function verifyState(top: string) {
  const dir = runCheckoutGit(top, ['rev-parse', '--absolute-git-dir']).trim();
  if (blockedStates.some(file => existsSync(join(dir, file)))) throw new Error('Git 操作正在进行，请先处理完毕');
  const tracked = names(runCheckoutGit(top, ['ls-files', '-v', '-z']));
  if (tracked.some(row => !row.startsWith('H '))) throw new Error('存在冲突、跳过检出或假定未变的文件');
  const index = runCheckoutGit(top, ['ls-files', '--stage', '-z']);
  if (names(index).some(row => !/^(?:100644|100755|120000) [\da-f]+ 0\t/.test(row))) {
    throw new Error('当前索引包含未合并文件或子模块');
  }
  return index;
}

/** 只读确认。绑定实际检出目录、分支、索引及变更元数据，不向设备发送文件内容或路径清单。 */
export function checkoutVersion(root: string): string {
  const key = restoreIdentity(root);
  if (!key || realpathSync(runCheckoutGit(root, ['rev-parse', '--show-toplevel']).trim()) !== realpathSync(root)) {
    throw new Error('需要原项目根目录');
  }
  const index = verifyState(root);
  const status = runCheckoutGit(root, ['status', '--porcelain=v1', '-z', '--branch', '--no-renames', '--untracked-files=all']);
  const metadata = names(status).filter(row => !row.startsWith('## ')).map(row => {
    if (row.startsWith(' A ')) throw new Error('暂存区含意向添加的文件，请先暂存或取消意向添加');
    const file = row.slice(3);
    if (!file || file.includes('\uFFFD') || file.endsWith('/') || file.startsWith('/') || file.split('/').includes('..')) {
      throw new Error('无法核对变化的文件');
    }
    const info = lstatSync(join(root, file), { bigint: true, throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isFile() && !info.isSymbolicLink()) throw new Error('发现嵌套仓库或特殊文件');
    return [info.dev, info.ino, info.mtimeNs, info.ctimeNs, info.size, info.mode].map(String);
  });
  return stamp(key, index, status, metadata, runGit(root, ['rev-parse', '-q', '--verify', 'HEAD'], { okCodes: [1] }));
}

function git(top: string, args: string[], options: RunGitOptions = {}): string {
  return runGit(top, ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
    timeoutMs: 300_000, ...options, env: { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
  });
}

const normalize = (file: string) => file.replace(/\/$/, '').normalize('NFC').toLowerCase();

function protectIgnored(top: string, target: Checkpoint): string[] {
  // read-tree 的两树合并会拒绝未跟踪文件冲突，但允许覆盖被忽略的文件。必须额外比较。
  const ignored = names(git(top, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']));
  const files = new Set<string>();
  const parents = new Set<string>();
  for (const path of ignored) {
    if (path.includes('\uFFFD')) throw new Error('无法辨认被忽略的路径');
    const item = normalize(path);
    files.add(item);
    const bits = item.split('/');
    for (let j = 1; j < bits.length; j++) parents.add(bits.slice(0, j).join('/'));
  }
  for (const row of names(git(top, ['ls-tree', '-r', '-z', target.tree]))) {
    const file = normalize(row.slice(row.indexOf('\t') + 1));
    if (!/^(?:100644|100755|120000) blob /.test(row) || file.includes('\uFFFD')) {
      throw new Error('检查点包含子模块或无法辨认的路径');
    }
    const parts = file.split('/');
    if (parents.has(file) || parts.some((_, j) => files.has(parts.slice(0, j + 1).join('/')))) {
      throw new Error('检查点会覆盖本机忽略的文件，请先把冲突文件移到安全的位置');
    }
  }
  return [...files].map(file => stamp(file));
}

/** 恢复备份时避免把原本被忽略、因规则切换才可见的本地文件加入新备份或从磁盘删除。 */
export function preservedLocalFiles(top: string, hashes: string[]): string[] {
  if (!hashes.length) return [];
  const saved = new Set(hashes);
  const visited = new Map<string, boolean>();
  return names(git(top, ['ls-files', '--others', '--exclude-standard', '-z'])).filter(file => {
    if (file.includes('\uFFFD')) throw new Error('无法辨认工作区的路径');
    const parts = normalize(file).split('/');
    return parts.some((_, i) => {
      const path = parts.slice(0, i + 1).join('/');
      if (!visited.has(path)) visited.set(path, saved.has(stamp(path)));
      return visited.get(path);
    });
  });
}

export function verifyTarget(top: string, target: Checkpoint): string[] {
  if (git(top, ['rev-parse', '--verify', target.ref + '^{commit}']).trim() !== target.commit ||
      git(top, ['rev-parse', '--verify', target.commit + '^{tree}']).trim() !== target.tree ||
      target.indexTree && git(top, ['rev-parse', '--verify', target.indexTree + '^{tree}']).trim() !== target.indexTree) {
    throw new Error('检查点引用已经变化');
  }
  verifyState(top);
  return protectIgnored(top, target);
}

/** 另存真实索引。撤销回滚时能取回只在暂存区存在的版本，含暂存后又编辑的文件。 */
export function preserveIndex(top: string, backup: Checkpoint): string {
  const tree = git(top, ['write-tree']).trim();
  if (names(git(top, ['ls-files', '-z'])).length !== names(git(top, ['ls-tree', '-r', '--name-only', '-z', tree])).length) {
    throw new Error('暂存区包含无法完整保存的标记，暂未切换工作树');
  }
  git(top, ['update-ref', backup.ref + '-index', tree]);
  return tree;
}

/** 临时索引只包含备份里确实存下来的文件。不会在恢复 .gitignore 后重新枚举并删除工作区文件。 */
export function switchTrees(top: string, from: Checkpoint, to: Checkpoint, indexFile: string) {
  const options = { indexFile };
  git(top, ['read-tree', from.tree], options);
  git(top, ['update-index', '--refresh'], options);
  git(top, ['read-tree', '-m', '-u', from.tree, to.tree], options);
  // 只验证恢复集合。恢复 .gitignore 后才变得可见的本地文件不能被重新 add 到对象库。
  git(top, ['update-index', '--refresh'], options);
  git(top, ['diff-files', '--quiet', '--no-ext-diff'], options);
  const actual = git(top, ['write-tree'], options).trim();
  if (actual !== to.tree) return actual;
  if (git(top, ['write-tree']).trim() !== from.indexTree) throw new Error('恢复期间暂存区已改变，未替换暂存区');
  git(top, ['read-tree', to.indexTree ?? to.tree]);
  return actual;
}
