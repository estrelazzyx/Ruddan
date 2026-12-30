import { saveSquash, squashDraft, takeSquash } from './pr-squash.ts';
import { confirmOnDesktop } from './native-confirm.ts';
import { RpcError, type PullRequest, type RpcParams, type RpcResult } from '@marina/contracts';
import { assertCanMerge, PrFlowError } from '@marina/pr-flow';
import { canMerge } from '@marina/review-core';
import { platformToken } from './forge.ts';
import { appendAudit } from './permissions/audit.ts';
import { readJson, readPr, target } from './pr-status.ts';
import { linkedPr } from './publish.ts';
import type { Attempt } from './auto-merge.ts';
import type { AppContext } from './rpc.ts';

function nativeConfirmation(message: string, automatic = false) {
  return confirmOnDesktop(message, automatic ? '启用自动合并' : '确认合并');
}

function checkRemote(pr: PullRequest, head: string, base: string) {
  if (pr.state !== 'open' || pr.snapshot?.head !== head || pr.snapshot.baseBranch !== base) {
    throw new RpcError('conflict', 'PR 状态、分支头或目标分支已变化，请重新同步');
  }
  if (pr.hasConflicts !== false || pr.snapshot.inMergeQueue || pr.snapshot.requiredPassed === false ||
    pr.snapshot.incomplete.includes('checks') || !['passed', 'none'].includes(pr.checks)) {
    throw new RpcError('conflict', 'PR 已在合并队列，或尚未确认检查通过且无冲突，请同步后核对');
  }
}

export type MergeServices = { confirm: typeof nativeConfirmation; request: typeof fetch; credential: typeof platformToken };

function mergeTarget(ctx: AppContext, id: string, input: RpcParams<'git.previewSquash'>, allowWaiting = false) {
  const prior = linkedPr(ctx, id);
  const head = prior?.snapshot?.head;
  const base = prior?.snapshot?.baseBranch;
  if (!prior?.snapshot || !head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || !base ||
    prior.snapshot.id !== input.snapshotId || head !== input.expectedHead) {
    throw new RpcError('conflict', '请同步 PR 并核对完整提交号和目标分支');
  }
  const { forge, lab, gitee, bb, root, path } = target(prior);
  if (gitee || bb) throw new RpcError('unsupported', '此平台暂不支持带提交号的合并');
  ctx.autoMerge.assertAvailable(id, prior.url);
  if (allowWaiting) {
    if (prior.state !== 'open' || prior.hasConflicts === true || prior.snapshot.inMergeQueue || prior.snapshot.mergeGate === 'blocked' ||
      prior.snapshot.incomplete.includes('checks') || !['none', 'passed', 'pending'].includes(prior.checks)) {
      throw new RpcError('conflict', '请先检查 PR 冲突、草稿、合并队列或失败的检查');
    }
  } else checkRemote(prior, head, base);
  return { prior, head, base, forge, lab, root, path };
}

export async function previewSquash(ctx: AppContext, id: string, input: RpcParams<'git.previewSquash'>) {
  const { prior, forge } = mergeTarget(ctx, id, input, true);
  const token = await (ctx.mergeServices?.credential ?? platformToken)(forge);
  const draft = await squashDraft(prior, token, ctx.mergeServices?.request ?? fetch);
  mergeTarget(ctx, id, input, true);
  return saveSquash(ctx, id, input.snapshotId, draft);
}

type Target = ReturnType<typeof mergeTarget>;
type Squash = ReturnType<typeof takeSquash> | null;
type Inspect = () => Promise<RpcResult<'change.get'>>;
type Start = Extract<RpcParams<'git.autoMerge'>, { action: 'start' }>;
type Locked = (task: (inspect: Inspect) => ReturnType<Attempt>) => ReturnType<Attempt>;

async function checkLocal(ctx: AppContext, id: string, target: Target, inspect: Inspect, snapshotId?: string) {
  const snapshot = await inspect();
  const thread = ctx.orchestrator.getThread(id);
  const current = linkedPr(ctx, id);
  if (!thread || thread.isArchived || ctx.orchestrator.hasBackground(id) || !['ready', 'idle'].includes(thread.status) ||
    current?.url !== target.prior.url || current.state !== 'open' || current.snapshot?.head !== target.head ||
    current.snapshot.baseBranch !== target.base || (snapshotId && current.snapshot.id !== snapshotId) ||
    snapshot.head !== target.head || snapshot.pkg.diff.length) {
    throw new RpcError('conflict', '线程、PR 或本地工作区已变化，请重新审查');
  }
  const { evidence, verification } = snapshot.pkg;
  const decision = canMerge(evidence, { enforce: true });
  if (!decision.allowed || !evidence.checks.length || !verification?.command || !verification.approved ||
    verification.problem || verification.running || !verification.canRun) {
    throw new RpcError('conflict', '需要当前提交完整、有效且通过的验证证据。请核对验证命令并重新验证。');
  }
}

function auditMerge(ctx: AppContext, id: string, action: 'merge-rejected' | 'merge-confirmed' | 'merge-completed', detail: string) {
  appendAudit(ctx.orchestrator.store.db, { threadId: id, actorKind: action === 'merge-completed' ? 'system' : 'user',
    actor: 'local', mode: ctx.orchestrator.getThread(id)!.mode, at: Date.now(), action, detail });
}

async function authorize(ctx: AppContext, id: string, input: RpcParams<'git.mergePr'>, inspect: Inspect,
  deps: MergeServices, hours?: number) {
  const target = mergeTarget(ctx, id, input, !!hours);
  const { prior, head, base } = target;
  const squash = input.squashTicket === undefined ? null : takeSquash(ctx, id, input.snapshotId, input.squashTicket);
  await checkLocal(ctx, id, target, inspect, input.snapshotId);
  const detail = JSON.stringify({ url: prior.url, head, base, ...(hours ? { hours } : {}), ...(squash ? {
    squash: { commits: squash.commits, removed: squash.removed, digest: squash.digest },
  } : {}) });
  const accepted = await deps.confirm([hours
    ? `授权 Ruddan 在未来 ${hours} 小时内自动合并这一次 PR？平台允许且检查通过后将直接提交合并，不再弹窗。服务重启后失效。`
    : '将以下 PR 合并到远端目标分支？', prior.url, '目标分支 ' + base, '提交 ' + head,
    squash ? `压缩合并 ${squash.commits} 个提交，移除 ${squash.removed} 条智能体共同署名。预览编号 ${squash.digest.slice(0, 12)}`
      : '使用平台默认合并方式，保留署名设置。',
    '此操作会更改远端仓库。若非本人发起，请取消。'].join('\n\n'), !!hours);
  if (!hours || !accepted) auditMerge(ctx, id, accepted ? 'merge-confirmed' : 'merge-rejected', detail);
  if (!accepted) throw new RpcError('permission_denied', '已取消合并');
  await checkLocal(ctx, id, target, inspect, input.snapshotId);
  return { target, squash, detail };
}

async function mergeFields(fresh: PullRequest, lab: boolean, squash: Squash, token: string, deps: MergeServices) {
  if (!squash) return {};
  const draft = await squashDraft(fresh, token, deps.request);
  if (draft.digest !== squash.digest) throw new RpcError('conflict', '提交或说明已变化，请重新同步并预览');
  return lab ? { squash: true, squash_commit_message: draft.text }
    : { merge_method: 'squash', commit_title: draft.subject, commit_message: draft.text.slice(draft.subject.length).trimStart() };
}

function verifyHead(fresh: PullRequest, head: string, base: string) {
  try {
    assertCanMerge({ requestedBy: 'human', state: fresh.state, expectedHeadSha: head, currentHeadSha: fresh.snapshot?.head ?? null });
  } catch (err) {
    if (err instanceof PrFlowError) throw new RpcError('conflict', err.message);
    throw err;
  }
  checkRemote(fresh, head, base);
}

export async function mergePr(ctx: AppContext, id: string, input: RpcParams<'git.mergePr'>, inspect: Inspect,
  deps: MergeServices = ctx.mergeServices ?? { confirm: nativeConfirmation, request: fetch, credential: platformToken }) {
  const { target, squash, detail } = await authorize(ctx, id, input, inspect, deps);
  const { prior, head, base, forge, lab } = target;
  const token = await deps.credential(forge);
  const fresh = await readPr(prior, deps.request, async () => token);
  verifyHead(fresh, head, base);
  const fields = await mergeFields(fresh, lab, squash, token, deps);
  await checkLocal(ctx, id, target, inspect, input.snapshotId);
  ctx.autoMerge.assertAvailable(id, prior.url);
  return submitMerge(ctx, id, target, deps, fresh, token, fields, detail);
}

export async function armAutoMerge(ctx: AppContext, id: string, input: Start, inspect: Inspect, lock: Locked) {
  if (![1, 4, 12, 24].includes(input.hours)) throw new RpcError('invalid_params', '请选择自动合并的等待时长');
  const deps = ctx.mergeServices ?? { confirm: nativeConfirmation, request: fetch, credential: platformToken };
  const { target, squash, detail } = await authorize(ctx, id, input, inspect, deps, input.hours);
  const { prior, head, base, forge, lab } = target;
  const expiresAt = Date.now() + input.hours * 3600000;
  const attempt: Attempt = async (claim, active) => {
    const current = linkedPr(ctx, id);
    if (current?.url !== prior.url || current.state !== 'open' || current.snapshot?.head !== head ||
      current.snapshot.baseBranch !== base) return 'changed';
    let token: string;
    let fresh: PullRequest;
    try {
      token = await deps.credential(forge);
      if (!active()) return 'cancelled';
      fresh = await readPr(prior, deps.request, async () => token);
    } catch { return 'read'; }
    if (!active()) return 'cancelled';
    const snap = fresh.snapshot;
    if (fresh.state !== 'open' || !snap || snap.head !== head || snap.baseBranch !== base) return 'changed';
    if (fresh.hasConflicts || snap.inMergeQueue || snap.mergeGate === 'blocked') return 'blocked';
    if (fresh.checks === 'failed') return 'checks';
    if (!snap.mergeGate || snap.incomplete.includes('checks') || fresh.checks === 'unknown' ||
      (prior.checks !== 'none' && fresh.checks === 'none')) return 'read';
    if (fresh.checks === 'pending' || snap.requiredPassed === false) return 'waiting-checks';
    if (fresh.hasConflicts !== false || snap.mergeGate !== 'ready') return 'waiting-platform';
    verifyHead(fresh, head, base);
    let fields;
    try { fields = await mergeFields(fresh, lab, squash, token, deps); }
    catch (err) { return err instanceof RpcError && err.code === 'conflict' ? 'changed' : 'read'; }
    if (!active()) return 'cancelled';
    return lock(async inspectNow => {
      // 人工刷新和后台监视均可能在平台请求期间写入更新的快照。变更后必须重新核对。
      if (linkedPr(ctx, id)?.snapshot?.id !== current.snapshot?.id) return 'waiting-platform';
      await checkLocal(ctx, id, target, inspectNow, current.snapshot?.id);
      if (!claim()) return 'cancelled';
      try {
        await submitMerge(ctx, id, target, deps, fresh, token, fields, detail);
        return 'merged';
      } catch (err) { return err instanceof RpcError && err.code === 'conflict' ? 'rejected' : 'uncertain'; }
    });
  };
  return ctx.autoMerge.arm(id, { url: prior.url, head, base, squash: !!squash, expiresAt }, detail, attempt);
}

async function submitMerge(ctx: AppContext, id: string, target: Target, deps: MergeServices,
  fresh: PullRequest, token: string, fields: object, detail: string) {
  const { prior, lab, root, path, head } = target;
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (lab) headers['PRIVATE-TOKEN'] = token;
    else headers.Authorization = 'Bearer ' + token;
    const response = await deps.request(root + path + '/merge', { method: 'PUT', headers, redirect: 'error',
      body: JSON.stringify({ sha: head, ...fields }), signal: AbortSignal.timeout(30000) });
    if (response.status === 409) {
      await response.body?.cancel();
      throw new RpcError('conflict', '平台拒绝合并，分支头可能已移动，请同步 PR');
    }
    const data = await readJson(response) as { state?: string; merged?: boolean; iid?: number };
    if (lab ? data.state !== 'merged' || String(data.iid) !== prior.id : data.merged !== true) throw new Error();
    const pr: PullRequest = { ...fresh, state: 'merged' };
    auditMerge(ctx, id, 'merge-completed', detail);
    if (linkedPr(ctx, id)?.url === prior.url) {
      ctx.orchestrator.store.db.raw.prepare('UPDATE thread_pr SET pr=? WHERE thread_id=?').run(JSON.stringify(pr), id);
      ctx.orchestrator.waits.prChanged(id);
      ctx.prWatch.remove(id);
    }
    return { pr };
  } catch (err) {
    if (err instanceof RpcError && err.code === 'conflict') throw err;
    throw new RpcError('unavailable', '未能确认合并结果。请先同步 PR 或到平台核对，避免重复操作。');
  }
}
