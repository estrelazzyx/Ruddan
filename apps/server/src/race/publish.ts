/**
 * FR-ORG-12. 只发布刚比较过的那棵树。新分支独立于父对话和每个候选的 HEAD、工作目录与索引。
 * 预览票据仅保存在本次主机进程中。用户确认后先记录意图，再原子地创建本地引用，最后才允许推送。
 */
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { hasAllScopes, RpcError, type RacePublication, type RacePublishPlan } from '@marina/contracts';
import { pushNewBranch } from '@marina/git-core';
import { invalid, optionalText, recordOf, textOf } from '../params.ts';
import { appendAudit } from '../permissions/audit.ts';
import { hookFingerprints, type HookFingerprint } from '../permissions/hooks.ts';
import type { AppContext, Connection } from '../rpc.ts';
import { listActiveHooks, runCheckoutGit, runGit } from '../workspace/git.ts';
import { restoreIdentity, stamp } from '../workspace/restore-git.ts';
import { holdWorkspace } from '../workspace/usage.ts';
import { objectID, winnerWorkspaceVersion } from './winner-workspace.ts';

export { winnerWorkspaceVersion };

export interface WinnerSnapshot {
  taskId: string;
  childThreadId: string;
  version: string;
  head: string;
  tree: string;
  base: string;
  branch: string;
}

type Inspect = (taskId: string) => Promise<WinnerSnapshot>;
type Scope = { threadId: string; raceId: string };
type Target = { remote?: string; destination?: string; fingerprint?: string; hooks: HookFingerprint[] };
type Pending = Scope & {
  ticket: string; expiresAt: number; target: Target; source: WinnerSnapshot; version: string;
  branch: string; head: string; commit?: string; includesUncommitted: boolean; projectKey: string;
};

const slots = new WeakMap<AppContext['orchestrator'], Map<string, Pending>>();
const busy = new WeakMap<AppContext['orchestrator'], Set<string>>();
const raceID = /^[0-9a-f]{32}$/;
const name = (id: string) => 'ruddan/race-' + id;
const conflict = (reason: string): never => { throw new RpcError('conflict', reason); };
const changed = () => conflict('候选的分支、暂存区或工作树已变化，请重新比较。');
const renew = (): never => { throw new RpcError('confirmation_required', '请重新核对并确认本次发布。'); };

function request(conn: Connection, raw: unknown, plan = false) {
  if (conn.restrictToThread !== undefined || conn.sessionId !== undefined || conn.transport || conn.pending ||
      !hasAllScopes(conn.scopes, ['thread:read','thread:write','terminal:operate'])) {
    throw new RpcError('permission_denied', '仅允许本机用户确认竞速发布。');
  }
  const input = recordOf(raw);
  const allowed = ['threadId','raceId',...(plan ? ['taskId','expectedVersion','remote'] : ['ticket'])];
  if (Object.keys(input).some(key => !allowed.includes(key))) invalid('发布不能替换来源、目标分支或提交。');
  const raceId = textOf(input,'raceId');
  if (!raceID.test(raceId)) invalid('竞速编号不正确。');
  return { input, raceId, threadId: textOf(input,'threadId') };
}

/** 一个竞速一次只允许一个选择在核对或发布，包括等待异步 Git 操作的时间。 */
async function exclusive<T>(ctx: AppContext, id: string, action: () => Promise<T>): Promise<T> {
  const active = busy.get(ctx.orchestrator) ?? new Set<string>();
  busy.set(ctx.orchestrator, active);
  if (active.has(id)) return conflict('正在核对或发布这场竞速，请刷新后查看结果。');
  active.add(id);
  try {
    return await action();
  } catch (error) {
    if (error instanceof RpcError) throw error;
    throw new RpcError('unavailable', '无法核实竞速仓库或发布结果，请先核对本地分支和记录。');
  } finally { active.delete(id); }
}

function project(ctx: AppContext, threadId: string) {
  const parent = ctx.orchestrator.store.getThread(threadId);
  if (!parent?.projectId || parent.isArchived) return conflict('原对话已归档或项目不可用。');
  return parent.projectId;
}

function owned(ctx: AppContext, scope: Scope, source: WinnerSnapshot) {
  const core = ctx.orchestrator;
  const root = project(ctx, scope.threadId);
  const lane = core.modules.workspace.getWorktree(source.childThreadId);
  if (!lane || lane.projectRoot !== root || lane.branch !== source.branch || lane.baseCommit !== source.base ||
      ![source.tree,source.head,source.base].every(value => objectID.test(value))) return changed();
  if (!core.store.db.raw.prepare('SELECT 1 FROM delegated_tasks WHERE child=? AND parent=?')
      .get(source.childThreadId, scope.threadId)) return changed();
  const projectKey = restoreIdentity(root);
  if (!projectKey) return changed();
  return { root, projectKey };
}

function inspectTarget(root: string, remote?: string): Target {
  const names = remote ? ['reference-transaction','pre-push'] : ['reference-transaction'];
  const hooks = hookFingerprints(listActiveHooks(root, names));
  if (hooks.some(h => !h.sha256)) return conflict('无法核对发布钩子。');
  if (!remote) return { hooks };
  const read = (...args: string[]) => runCheckoutGit(root, args).replace(/\n$/, '');
  if (!/^[\w][\w./-]*$/.test(remote) || !read('remote').split('\n').includes(remote)) invalid('请选择项目已配置的远端。');
  const url = read('remote', 'get-url', '--push', '--all', remote);
  if (!url || /[\r\n\u0000]/.test(url)) invalid('请配置唯一的推送地址。');
  if (runGit(root, ['config','--bool','--get','remote.' + remote + '.mirror'], { okCodes:[1] }).trim() === 'true') {
    invalid('不能向镜像远端发布单个竞速分支。');
  }
  let destination = url;
  if (/^(?:https|ssh):\/\/[^\s?#]+$/.test(url)) {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    destination = parsed.href;
  } else if (/^(?:[\w.-]+@)?[\w.-]+:[^/:\s?#][^\s?#]*$/.test(url)) {
    destination = url.replace(/^[\w.-]+@/, '');
  } else if (!isAbsolute(url)) invalid('请使用 HTTPS、SSH 或本地绝对路径远端。');
  return { remote, destination, fingerprint:stamp(url), hooks };
}

function localHead(root: string, branch: string) {
  const ref = 'refs/heads/' + branch;
  if (runGit(root, ['symbolic-ref','--quiet',ref], {okCodes:[1]}).trim()) return conflict('目标名称已被其他引用占用。');
  return runGit(root, ['rev-parse','--verify','--quiet',ref], {okCodes:[1]}).trim();
}

function checkFree(root: string, branch: string) {
  if (localHead(root, branch)) conflict('同名发布分支已存在，未覆盖。请核对原有分支。');
}

function snapshotCommit(root: string, source: WinnerSnapshot, raceId: string, at: number) {
  const { tree, base, head } = source;
  const baseTree = runCheckoutGit(root, ['rev-parse', base + '^{tree}']).trim();
  if (tree === baseTree) return conflict('该候选相对起点没有改动。');
  runCheckoutGit(root, ['merge-base','--is-ancestor',base,head]);
  const includesUncommitted = tree !== runCheckoutGit(root, ['rev-parse',head + '^{tree}']).trim();
  // 只有一个直接基于共同起点的干净提交时原样保留。其余情况只发布最终树，避免夹带中途已撤回的内容。
  if (!includesUncommitted && runCheckoutGit(root, ['rev-list','--parents','-n','1',head]).trim() === head + ' ' + base) {
    return { head, includesUncommitted };
  }
  const identity = 'Ruddan <ruddan@localhost> ' + Math.floor(at / 1000) + ' +0000';
  const commit = 'tree ' + tree + '\nparent ' + base + '\nauthor ' + identity + '\ncommitter ' + identity +
    '\n\nRuddan race ' + raceId + '\n';
  // 预览只计算对象号，不创建引用，不添加提交，也不要求用户在工作区暂存改动。
  const prepared = runGit(root, ['hash-object','-t','commit','--stdin'], { input:commit }).trim();
  return { head: prepared, includesUncommitted, commit };
}

function planView(item: Pending): RacePublishPlan {
  const { ticket, branch, head, expiresAt, includesUncommitted, target } = item;
  return { ticket, branch, head, expiresAt, includesUncommitted, sourceHead:item.source.head,
    hooks: target.hooks.map(h => h.file), ...(target.remote ? {remote:target.remote, destination:target.destination} : {}) };
}

export async function planWinner(ctx: AppContext, conn: Connection, raw: unknown, inspect: Inspect): Promise<RacePublishPlan> {
  const { input, threadId, raceId } = request(conn, raw, true);
  const taskId = textOf(input, 'taskId');
  const expected = textOf(input, 'expectedVersion', 512);
  const remote = optionalText(input, 'remote', 256);
  return exclusive(ctx, raceId, async () => {
    const core = ctx.orchestrator;
    const tickets = slots.get(core) ?? new Map<string, Pending>();
    slots.set(core, tickets);
    for (const [id, item] of tickets) if (id === raceId || item.expiresAt <= core.now()) tickets.delete(id);
    const source = await inspect(taskId);
    if (source.taskId !== taskId || source.version !== expected) return changed();
    const release = holdWorkspace(core, source.childThreadId);
    try {
      const version = await winnerWorkspaceVersion(ctx, source.childThreadId, source.head, source.tree);
      if (!version) return changed();
      const { root, projectKey } = owned(ctx, {threadId,raceId}, source);
      const branch = name(raceId);
      checkFree(root, branch);
      const target = inspectTarget(root, remote);
      const at = core.now();
      const item: Pending = { ticket:randomUUID(), threadId, raceId, target, projectKey, version,
        source:{...source}, branch, expiresAt:at+120_000, ...snapshotCommit(root,source,raceId,at) };
      tickets.set(raceId, item);
      return planView(item);
    } finally { release(); }
  });
}

function consume(ctx: AppContext, conn: Connection, raw: unknown): Pending {
  const { input, raceId, threadId } = request(conn,raw);
  const tickets = slots.get(ctx.orchestrator);
  const item = tickets?.get(raceId);
  if (!item || item.threadId !== threadId || item.ticket !== textOf(input,'ticket')) return renew();
  tickets!.delete(raceId);
  if (item.expiresAt <= ctx.orchestrator.now()) return renew();
  return item;
}

function audit(ctx: AppContext, item: Pending, publication?: RacePublication) {
  const { threadId, raceId, target, source } = item;
  const parent = ctx.orchestrator.store.getThread(threadId);
  if (!parent) throw new RpcError('not_found', '原对话不存在。');
  appendAudit(ctx.orchestrator.store.db, {
    threadId, actorKind:'user', actor:'local', mode:parent.mode, at:ctx.orchestrator.now(),
    requestId: 'race:' + raceId,
    action: target.remote ? (publication ? 'push-confirmed' : 'push-rejected') : (publication ? 'approved' : 'denied'),
    detail: JSON.stringify({ kind:'race-publish', taskId:source.taskId, version:source.version, sourceHead:source.head,
      branch:item.branch, head:item.head, projectKey:item.projectKey, remote:target.remote, hooks:target.hooks, publication }),
  });
}

export function cancelWinner(ctx: AppContext, conn: Connection, raw: unknown): Record<string, never> {
  audit(ctx, consume(ctx,conn,raw));
  return {};
}

/** 只补回已确认且可证实的本地结果。即使进程在推送途中退出也不自动重发。 */
export function recoverWinner(ctx: AppContext, threadId: string, raceId: string): RacePublication | undefined {
  if (!raceID.test(raceId)) return;
  const row = ctx.orchestrator.store.db.raw.prepare(
    "SELECT detail FROM approval_audit WHERE thread_id=? AND request_id=? AND actor_kind='user' AND " +
    "audit_action IN ('approved','push-confirmed') ORDER BY id DESC LIMIT 1").get(threadId,'race:' + raceId);
  if (typeof row?.detail !== 'string') return;
  try {
    const root = project(ctx,threadId);
    const detail = JSON.parse(row.detail);
    const pub: RacePublication = detail.publication;
    if (detail.kind === 'race-publish' && detail.projectKey === restoreIdentity(root) &&
        pub?.branch === name(raceId) && objectID.test(pub.head) && localHead(root,pub.branch) === pub.head) return pub;
  } catch { /* 缺少确切证据时不认定已发布。 */ }
}

export async function publishWinner(ctx: AppContext, conn: Connection, raw: unknown, inspect: Inspect,
  save: (publication: RacePublication) => void): Promise<RacePublication> {
  const item = consume(ctx,conn,raw);
  return exclusive(ctx,item.raceId, async () => {
    const core = ctx.orchestrator;
    const { source, head, branch, target } = item;
    const release = holdWorkspace(core,source.childThreadId);
    try {
      const latest = await inspect(source.taskId);
      if (latest.taskId !== source.taskId || latest.childThreadId !== source.childThreadId ||
          latest.version !== source.version || latest.branch !== source.branch || latest.base !== source.base ||
          latest.head !== source.head || latest.tree !== source.tree) return changed();
      if (await winnerWorkspaceVersion(ctx, source.childThreadId, source.head, source.tree) !== item.version) return changed();
      const { root, projectKey } = owned(ctx, item, source);
      if (projectKey !== item.projectKey) return changed();
      checkFree(root,branch);
      if (stamp(inspectTarget(root, target.remote)) !== stamp(target)) return conflict('远端或发布钩子已变化，请重新确认。');
      if (item.expiresAt <= core.now()) return renew();
      const pub: RacePublication = { taskId:source.taskId, branch, head, at:core.now(),
        ...(target.remote ? { remote:target.remote, remoteState:'uncertain' } : {}) };
      audit(ctx,item,pub);
      if (item.commit && runGit(root, ['hash-object','-w','-t','commit','--stdin'], {input:item.commit}).trim() !== head) {
        return changed();
      }
      // 旧值必须为空。即使另一个进程抢先创建同名分支，也不会覆盖其引用。
      try {
        runCheckoutGit(root, ['update-ref','--no-deref','refs/heads/' + branch,head,'0'.repeat(head.length)]);
      } catch { return conflict('未能确认创建本地分支，请核实同名分支与 Git 钩子。'); }
      save(pub);
      if (!target.remote) return pub;
      // 本地引用钩子可能再次修改配置。未拿到远端成功回执时仅保留本地结果，交给人核对。
      try {
        if (localHead(root,branch) !== head || stamp(inspectTarget(root,target.remote)) !== stamp(target)) return pub;
        await pushNewBranch(root,target.remote,branch,head);
      } catch { return pub; }
      const sent: RacePublication = { ...pub, remoteState:'sent' };
      save(sent);
      return sent;
    } finally { release(); }
  });
}
