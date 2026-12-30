import { basename } from 'node:path';
import { RpcError, type RpcParams, type WorktreeInfo } from '@marina/contracts';
import { invalid, optionalText, recordOf, textOf } from '../params.ts';
import { linkedPr } from '../linked-pr.ts';
import type { AppContext, Connection } from '../rpc.ts';
import { checkoutKey, checkoutRefs, inspectCheckout } from './checkout.ts';
import { cleanupThread } from './cleanup.ts';
import { currentUsage } from './usage.ts';
import { archiveOffer } from './retention.ts';
import type { WorktreeRecord } from './worktrees.ts';

async function measure(ctx: AppContext, record: WorktreeRecord): Promise<Pick<WorktreeInfo, 'diskBytes' | 'diskEstimate'>> {
  try {
    const before = checkoutKey(record.path);
    if (!before || (record.checkoutKey && record.checkoutKey !== before)) return { diskBytes: 0, diskEstimate: 'unknown' };
    const usage = await ctx.orchestrator.modules.workspace.diskUsage(record.path);
    if (checkoutKey(record.path) !== before) return { diskBytes: 0, diskEstimate: 'unknown' };
    return { diskBytes: usage.bytes, ...(usage.truncated ? { diskEstimate: 'partial' as const } : {}) };
  } catch { return { diskBytes: 0, diskEstimate: 'unknown' }; }
}

export async function worktreeList(ctx: AppContext, conn: Connection, params: RpcParams<'git.worktrees'>) {
  if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客不能浏览项目工作树');
  const id = optionalText(recordOf(params), 'threadId');
  const core = ctx.orchestrator;
  const ws = core.modules.workspace;
  const one = id === undefined ? null : ws.getWorktree(id);
  const records = id === undefined ? ws.listWorktrees() : one?.threadId === id ? [one] : [];
  const worktrees: WorktreeInfo[] = [];
  if (!records.length) return { worktrees };
  const local = !conn.transport && conn.sessionId === undefined;
  const usage = currentUsage(core);
  const refs = checkoutRefs();
  // 限制并行扫描数，避免很多目录同时打开。
  async function describe(tree: WorktreeRecord): Promise<WorktreeInfo> {
    const thread = usage.byId.get(tree.threadId);
    const denied = usage.block(tree);
    const state = denied === 'ownership' ? { merged: false, owned: false, blocked: denied }
      : await inspectCheckout(tree, refs);
    const disk = state.owned ? await measure(ctx, tree) : { diskBytes: 0, diskEstimate: 'unknown' as const };
    const blocked = !local ? 'localOnly' : denied ?? state.blocked ?? (disk.diskEstimate === 'unknown' ? 'unavailable' : undefined);
    const archiveCleanup = local && id && thread && !thread.isArchived && 'head' in state
      ? archiveOffer(core.settings(), tree, state.head) : undefined;
    const pendingCleanup = local && thread?.isArchived ? ws.retention.pending(tree.threadId) : undefined;
    return {
      threadId: tree.threadId, threadTitle: thread?.title ?? tree.branch,
      path: local ? tree.path : basename(tree.path), branch: tree.branch,
      baseBranch: tree.mergeRef?.replace(/^refs\/(heads|remotes)\//, '') ?? tree.baseRef ?? '—',
      ...disk,
      ...(archiveCleanup ? { archiveCleanup } : {}),
      ...(pendingCleanup ? { pendingCleanup } : {}),
      status: state.merged ? 'merged' : thread?.isArchived || !state.owned ? 'stale' : 'active',
      ...(blocked ? { cleanupBlocked: blocked } : state.version ? { cleanupVersion: state.version } : {}),
      prUrl: linkedPr(ctx, tree.threadId)?.url ?? null,
    };
  }
  for (let start = 0; start < records.length; start += 3) {
    worktrees.push(...await Promise.all(records.slice(start, start + 3).map(describe)));
  }
  return { worktrees };
}

export async function cleanupWorktree(ctx: AppContext, conn: Connection, params: RpcParams<'git.cleanupWorktree'>) {
  if (conn.restrictToThread !== undefined || conn.transport || conn.sessionId !== undefined) {
    throw new RpcError('permission_denied', '只能在本机清理工作树');
  }
  const input = recordOf(params);
  const id = textOf(input, 'threadId');
  if (input.confirm !== true) throw new RpcError('confirmation_required', '请先核对工作树路径和占用，再确认清理');
  const version = textOf(input, 'expectedVersion', 64);
  if (!/^[a-f0-9]{64}$/.test(version) || Object.keys(input).some(key => !['threadId', 'confirm', 'expectedVersion'].includes(key))) {
    invalid('请使用工作树列表中的版本，只能按线程清理');
  }
  const core = ctx.orchestrator;
  const record = core.modules.workspace.getWorktree(id);
  if (!record || record.threadId !== id) throw new RpcError('not_found', '没有可清理的工作树');
  await cleanupThread(core, record, version);
  core.commit(id, [{ type: 'thread.worktreeRemoved' }]);
  return {};
}
