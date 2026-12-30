import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { WorktreeBlock } from '@marina/contracts';
import type { WorktreeRecord } from './worktrees.ts';
import { readGit, runCheckoutGit } from './git.ts';

/** 只接受创建时能唯一解析到的分支。标签、游离 HEAD 和旧记录一律留给人工判断。 */
export function resolveMergeRef(root: string, from: string | null): string | null {
  try {
    const ref = runCheckoutGit(root, ['rev-parse', '--symbolic-full-name', '--verify', '--quiet', '--end-of-options', from ?? 'HEAD']).trim();
    return /^refs\/(?:heads|remotes)\/[^\s]+$/.test(ref) ? ref : null;
  } catch { return null; }
}

function fingerprint(values: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

/** 同一名字被重新用于另一个工作树时，绝不能沿用原目录的删除许可。链接和主工作树也不匹配。 */
export function checkoutKey(path: string): string | null {
  try {
    const dir = lstatSync(path, { bigint: true });
    const git = lstatSync(join(path, '.git'), { bigint: true });
    if (!dir.isDirectory() || !git.isFile() || git.size > 8192n) return null;
    const pointer = readFileSync(join(path, '.git'), 'utf8');
    if (!pointer.startsWith('gitdir: ')) return null;
    return fingerprint([realpathSync(path), pointer,
      ...[dir, git].map(s => [String(s.dev), String(s.ino), String(s.birthtimeNs)])]);
  } catch { return null; }
}

export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

export interface Inspection {
  merged: boolean;
  owned: boolean;
  blocked?: WorktreeBlock;
  version?: string;
  /** 只在已核实基准与工作树身份后提供，供归档决定绑定到当时的提交。 */
  head?: string;
}

/** -z 避免 Git 对中文、制表符或空格路径的转义。第一条始终是主工作树。 */
function registered(raw: string, path: string, branch: string) {
  const groups = raw.split('\0\0').filter(Boolean).map(entry => entry.split('\0'));
  const key = 'worktree ' + path;
  const matches = groups.filter(group => group[0] === key);
  const entry = matches[0];
  if (!entry || matches.length !== 1 || entry === groups[0] || !entry.includes('branch refs/heads/' + branch)) return null;
  const head = entry.find(field => field.startsWith('HEAD '))?.slice(5);
  if (!head || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return null;
  const nested = groups.some(group => group !== entry && group[0]?.startsWith('worktree ') && within(path, group[0].slice(9)));
  const locked = entry.some(field => /^(?:locked|prunable)(?: |$)/.test(field));
  return { head, locked, nested };
}

const operations = ['locked', 'index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge',
  'rebase-apply', 'sequencer', 'BISECT_LOG'];
const indexFlags = ['ls-files', '-v', '-z'];
const allFiles = ['-z', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'];

function inProgress(admin: string): boolean {
  return operations.some(file => existsSync(join(admin, file)));
}

// 只有 H 标记的普通跟踪项才能交给 status 检查。跳过检查的文件仍可能含本地改动。
function ordinaryIndex(raw: string): boolean {
  return raw.split('\0').every(row => !row || row.startsWith('H '));
}

function version(record: WorktreeRecord, head: string, target: string): string {
  return fingerprint([record.id, record.threadId, record.checkoutKey, record.path, record.branch, head, record.mergeRef, target]);
}

/** 异步检查期间也可能有人在别的程序里切换分支、提交或写入忽略文件。在移除前再次比较。 */
export function unchanged(record: WorktreeRecord, expected: string): boolean {
  if (!record.mergeRef || !record.checkoutKey || checkoutKey(record.path) !== record.checkoutKey) return false;
  try {
    const refs = runCheckoutGit(record.path, ['rev-parse', '--absolute-git-dir', '--revs-only',
      '--end-of-options', 'HEAD', record.mergeRef]).trimEnd().split('\n');
    const [admin, head, target] = refs;
    if (refs.length !== 3 || !admin || !head || !target || version(record, head, target) !== expected || inProgress(admin)) return false;
    const state = runCheckoutGit(record.path, ['status', '--porcelain=v2', '--branch', ...allFiles]);
    const fields = state.split('\0').filter(Boolean);
    return fields.every(field => field.startsWith('# ')) && fields.includes('# branch.oid ' + head) &&
      fields.includes('# branch.head ' + record.branch) && ordinaryIndex(runCheckoutGit(record.path, indexFlags)) &&
      !inProgress(admin) && checkoutKey(record.path) === record.checkoutKey;
  } catch { return false; }
}

/** 仅供一次列表请求共用。工作树自己的分支、索引和文件状态仍逐个读取。 */
export function checkoutRefs(read = readGit) {
  const values = new Map<string, Promise<string>>();
  function once(root: string, args: string[]) {
    const key = JSON.stringify([root, ...args]);
    let value = values.get(key);
    if (!value) {
      value = read(root, args);
      values.set(key, value);
    }
    return value;
  }
  return {
    listing: (root: string) => once(root, ['worktree', 'list', '--porcelain', '-z']),
    target: (root: string, ref: string) => once(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']),
  };
}

/** 在确认时重新走完全部检查。Git 无法证明状态时保留目录。 */
export async function inspectCheckout(
  record: WorktreeRecord, refs = checkoutRefs(), retention?: { head: string; expired: boolean },
): Promise<Inspection> {
  const { projectRoot, path, mergeRef, baseCommit, branch } = record;
  const reject = (blocked: WorktreeBlock, owned = false, merged = false): Inspection => ({ merged, owned, blocked });
  try {
    const key = checkoutKey(path);
    if (!key) return reject(existsSync(path) ? 'ownership' : 'unavailable');
    if (record.checkoutKey !== null && key !== record.checkoutKey) return reject('ownership');
    const realPath = realpathSync(path);
    if (within(realPath, realpathSync(projectRoot))) return reject('ownership');
    const raw = await refs.listing(projectRoot);
    const entry = registered(raw, realPath, branch);
    if (!entry) return reject('ownership');
    if (entry.nested) return reject('shared', true);
    if (entry.locked) return reject('locked', true);
    const facts = await readGit(path, ['rev-parse', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir', '--show-toplevel', 'HEAD']);
    const [admin, common, top, head] = facts.split('\n');
    if (!admin || !common || top !== realPath || head !== entry.head ||
      dirname(realpathSync(admin)) !== join(realpathSync(common), 'worktrees')) return reject('ownership');
    if (!record.checkoutKey || !mergeRef || !baseCommit || !/^refs\/(?:heads|remotes)\/[^\s]+$/.test(mergeRef) ||
      mergeRef === 'refs/heads/' + branch) return reject('unknownBase', true);
    if (inProgress(admin)) return reject('locked', true);
    if (retention && retention.head !== head) return { ...reject('ownership', true), head };
    if (head === baseCommit && !retention?.expired) return { ...reject('unmerged', true), head };
    const target = (await refs.target(projectRoot, mergeRef)).trim();
    // 必须是创建起点之后的提交，且确实可从原基准分支到达。不能因项目切换到其他分支而误判。
    const base = (await readGit(projectRoot, ['merge-base', head, baseCommit])).trim();
    if (base !== baseCommit) return reject('unmerged', true);
    const merged = head !== baseCommit && (head === target || (await readGit(projectRoot, ['merge-base', head, target])).trim() === head);
    // 只有已过保留期、提交仍与归档时一致的目录允许未合并。分支和提交仍须可到达。
    if (!merged && !retention?.expired) return { ...reject('unmerged', true), head };
    if (!ordinaryIndex(await readGit(path, indexFlags))) return { ...reject('dirty', true, merged), head };
    const changes = await readGit(path, ['status', '--porcelain=v1', ...allFiles]);
    if (changes) return { ...reject('dirty', true, merged), head };
    if (checkoutKey(path) !== key) return reject('ownership');
    return { merged, owned: true, head, version: version(record, head, target) };
  } catch { return reject('unavailable'); }
}
