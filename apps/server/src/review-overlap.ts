import { realpath } from 'node:fs/promises';
import type { ChangePackage, RpcResult } from '@marina/contracts';
import { git } from '@marina/git-core';
import { detectRiskFlags } from '@marina/review-core';
import type { AppContext } from './rpc.ts';

type Report = NonNullable<ChangePackage['overlap']>;
type Peer = {
  id: string; title: string; cwd: string; start_tree: string | null; end_tree: string | null;
  start_head: string | null; end_head: string | null;
};
const namesOnly = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z'];
const empty = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** 不跨仓库按相对路径猜重叠。只比对活跃线程和 Git 登记的同仓库工作树，不读取其他线程的文件正文。 */
export async function markOverlap(ctx: AppContext, snapshot: RpcResult<'change.get'>) {
  const { pkg, root, head } = snapshot;
  if (!pkg.diff.length) return;
  const matches = new Set(pkg.diff.flatMap(f => f.oldPath ? [f.path, f.oldPath] : [f.path]));
  const report: Report = { threads: [], incomplete: false };
  const overlap = new Set<string>();
  const deadline = Date.now() + 3000;
  async function run(cwd: string, args: string[]) {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw new Error('重叠检查超时');
    const result = await git(args, { cwd, reviewRead: true, maxOutputBytes: 2 * 1024 * 1024, timeoutMs });
    if (result.stdout.includes('\uFFFD')) report.incomplete = true;
    return result.stdout;
  }
  function record(peer: Peer, names: string[]) {
    const paths = [...new Set(names.filter(name => matches.has(name)))];
    if (!paths.length) return;
    for (const path of paths) overlap.add(path);
    report.threads.push({ id: peer.id, title: peer.title, paths: paths.slice(0, 10), count: paths.length });
  }
  try {
    const peers = ctx.orchestrator.store.db.raw.prepare(`
      SELECT t.id,t.title,t.cwd,r.start_tree,r.end_tree,r.start_head,r.end_head
      FROM threads t LEFT JOIN review_turn r ON r.thread_id=t.id AND t.turn_count=r.turn
      LEFT JOIN thread_pr p ON p.thread_id=t.id
      WHERE t.id<>? AND t.archived=0 AND COALESCE(json_extract(p.pr,'$.state'),'')<>'merged'
      ORDER BY t.updated_at DESC,t.id`).all(pkg.threadId) as unknown as Peer[];
    if (peers.length) {
      const here = await realpath(root);
      const listed = await run(root, ['worktree', 'list', '--porcelain', '-z']);
      const roots = new Set(listed.split('\0').filter(s => s.startsWith('worktree ')).map(s => s.slice(9)));
      const scans = new Map<string, string[]>();
      for (const peer of peers) {
        if (Date.now() >= deadline) { report.incomplete = true; break; }
        const cwd = await realpath(peer.cwd).catch(() => null);
        if (!cwd && roots.has(peer.cwd)) report.incomplete = true;
        if (!cwd || !roots.has(cwd)) continue;
        try {
          if (cwd === here) {
            // 共用目录的脏文件不能归给每一个线程。只认该线程最后一轮的起止快照，扣除期间引入的提交。
            if (!peer.start_tree || !peer.end_tree) continue;
            const paths = (await run(root, [...namesOnly, peer.start_tree, peer.end_tree, '--'])).split('\0');
            const excluded = peer.start_head === peer.end_head ? new Set<string>() :
              new Set((await run(root, [...namesOnly, peer.start_head ?? empty, peer.end_head ?? empty, '--'])).split('\0'));
            record(peer, paths.filter(path => !excluded.has(path)));
          } else {
            let paths = scans.get(cwd);
            if (!paths) {
              const base = head ? (await run(cwd, ['merge-base', head, 'HEAD'])).trim() : empty;
              const tracked = await run(cwd, [...namesOnly, base, '--']);
              const staged = await run(cwd, [...namesOnly, '--cached', 'HEAD', '--']);
              const untracked = await run(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
              paths = (tracked + staged + untracked).split('\0').filter(name => matches.has(name));
              scans.set(cwd, paths);
            }
            record(peer, paths);
          }
        } catch { report.incomplete = true; }
      }
    }
  } catch { report.incomplete = true; }
  // 使用 Git -z 给出的真实路径重新判定，避免带引号或非 ASCII 的文件名漏报。
  pkg.riskFlags = detectRiskFlags(pkg.diff, { overlapPaths: [...overlap] });
  if (report.incomplete || report.threads.length) pkg.overlap = report;
}
