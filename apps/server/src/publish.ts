import { issueBody, linkedIssues } from './issues.ts';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { RpcError, type PullRequest, type RpcParams } from '@marina/contracts';
import { publishingForge } from './forgejo-pr.ts';
import { git, type Repo } from '@marina/git-core';
import { openPr, platformToken, supportedForge, type Draft } from './forge.ts';
import { hookFingerprints, listPushHooks } from './permissions/hooks.ts';
import { appendAudit } from './permissions/audit.ts';
import { invalid, recordOf, textOf } from './params.ts';
import type { AppContext } from './rpc.ts';

type Plan = Awaited<ReturnType<typeof inspect>>;
type Pending = { ticket: string; expires: number; plan: Plan; draft: Draft | null; issueUrls?: string[] };
const pending = new WeakMap<AppContext['orchestrator'], Map<string, Pending>>();

export { linkedPr } from './linked-pr.ts';

async function inspect(repo: Repo, remote: string) {
  const run = async (...args: string[]) => (await git(args, { cwd: repo.root })).stdout;
  if (!/^[\w][\w./-]*$/.test(remote) || !(await run('remote')).split('\n').includes(remote)) invalid('请选择仓库已配置的远端');
  const head = await repo.head();
  if (!head) invalid('尚无可推送的提交');
  const ref = (await run('symbolic-ref', 'HEAD')).trim();
  if (!ref.startsWith('refs/heads/')) invalid('请先切换到本地分支');
  const branch = ref.slice('refs/heads/'.length);
  await repo.validateRefName(branch);
  const urls = (await run('remote', 'get-url', '--push', '--all', remote)).replace(/\n$/, '').split('\n');
  if (urls.length !== 1 || !urls[0]) invalid('请配置唯一的推送地址');
  const url = urls[0];
  const local = isAbsolute(url);
  const scp = /^(?:[\w.-]+@)?[\w.-]+:[^/:\s?#][^\s?#]*$/.test(url);
  if (!local && !scp && !/^(?:https|ssh):\/\/[^\s?#]+$/.test(url)) invalid('请使用 HTTPS、SSH 或本地绝对路径远端');
  const forge = publishingForge(url);
  let destination = url;
  if (!local && !scp) {
    const parsed = new URL(url);
    if (parsed.hostname !== forge.host || parsed.port) forge.kind = 'other';
    parsed.username = '';
    parsed.password = '';
    destination = parsed.href;
  }
  const dirty = !!(await git(['status', '--porcelain', '-z'], { cwd: repo.root, reviewRead: true })).stdout;
  const hooks = hookFingerprints(listPushHooks(repo.root));
  if (hooks.some(h => !h.sha256)) invalid('无法核对推送钩子');
  return { remote, branch, head, dirty, destination, hooks, forge, urlHash: createHash('sha256').update(url).digest('hex') };
}

export async function planPublish(ctx: AppContext, repo: Repo, id: string, input: RpcParams<'git.publishPlan'>) {
  const plan = await inspect(repo, textOf(input, 'remote', 256));
  if (input.expectedBranch !== plan.branch || input.expectedHead !== plan.head) throw new RpcError('conflict', '分支或提交已变化，请刷新后重新核对');
  let draft: Draft | null = null;
  let issueUrls: string[] | undefined;
  if (input.pr !== undefined) {
    if (!supportedForge(plan.forge)) throw new RpcError('unsupported', '直接创建 PR 支持 github.com、gitlab.com、gitee.com、bitbucket.org、Azure DevOps Services 和已配置的 Forgejo 站点');
    const pr = recordOf(input.pr);
    const base = textOf(pr, 'base', 256);
    const title = textOf(pr, 'title', 256).trim();
    if (!title || /[\r\n]/.test(title) || typeof pr.body !== 'string' || pr.body.length > 50000 || pr.body.includes('\0')) invalid('请检查 PR 标题与正文');
    if (base === plan.branch) invalid('请选择不同的目标分支');
    await repo.validateRefName(base);
    draft = { title, body: issueBody(ctx.orchestrator.store.db, id, pr.body, pr.issueUrls), base };
    if (pr.issueUrls !== undefined) issueUrls = linkedIssues(ctx.orchestrator.store.db, id).map(item => item.url);
  }
  const ticket = randomUUID();
  const entries = pending.get(ctx.orchestrator) ?? new Map<string, Pending>();
  pending.set(ctx.orchestrator, entries);
  for (const [key, item] of entries) if (item.expires < Date.now()) entries.delete(key);
  entries.set(id, { ticket, plan, draft, ...(issueUrls ? { issueUrls } : {}), expires: Date.now() + 120000 });
  return { ticket, destination: plan.destination, head: plan.head, branch: plan.branch,
    hooks: plan.hooks.map(h => h.file), dirty: plan.dirty, ...(draft ? { prBody: draft.body } : {}) };
}

function consume(ctx: AppContext, id: string, ticket: string) {
  const entries = pending.get(ctx.orchestrator);
  const item = entries?.get(id);
  if (!item || item.ticket !== ticket || item.expires < Date.now()) throw new RpcError('confirmation_required', '请重新核对并确认本次推送');
  entries!.delete(id);
  return item;
}

function audit(ctx: AppContext, id: string, item: Pending, confirmed: boolean) {
  const { branch, remote, head, hooks } = item.plan;
  appendAudit(ctx.orchestrator.store.db, {
    threadId: id, actorKind: 'user', actor: 'local', mode: ctx.orchestrator.getThread(id)!.mode, at: Date.now(),
    action: confirmed ? 'push-confirmed' : 'push-rejected', detail: JSON.stringify({ branch, remote, head, hooks, base: item.draft?.base }),
  });
}

export function cancelPublish(ctx: AppContext, id: string, input: RpcParams<'git.cancelPublish'>) {
  audit(ctx, id, consume(ctx, id, input.ticket), false);
}

export async function executePublish(ctx: AppContext, repo: Repo, id: string, input: RpcParams<'git.push'>, create: boolean) {
  const item = consume(ctx, id, input.ticket);
  const { plan, draft } = item;
  if (create !== !!draft) invalid('发布操作与预览不一致');
  const checkIssues = () => {
    if (item.issueUrls && JSON.stringify(item.issueUrls) !== JSON.stringify(linkedIssues(ctx.orchestrator.store.db, id).map(i => i.url))) {
      throw new RpcError('conflict', '工单关联已变化，请刷新并重新核对发布内容');
    }
  };
  checkIssues();
  const token = draft ? await (ctx.prServices?.credential ?? platformToken)(plan.forge) : '';
  const current = await inspect(repo, plan.remote);
  if (JSON.stringify(plan) !== JSON.stringify(current) || ctx.orchestrator.getThread(id)?.isArchived !== false) {
    throw new RpcError('conflict', '分支、提交、远端、工作区或钩子已变化，请重新确认');
  }
  checkIssues();
  audit(ctx, id, item, true);
  // 显式固定源提交与目标分支，即使 Git 启动时本地分支再次移动也不会发送未确认的新提交。
  try {
    await git(['push', '--no-follow-tags', '--recurse-submodules=no', '--', plan.remote, plan.head + ':refs/heads/' + plan.branch],
      { cwd: repo.root, timeoutMs: 90000 });
  } catch {
    throw new RpcError('unavailable', '未能确认推送成功，请核对远端状态、登录权限和 pre-push 钩子。不会强制覆盖远端。');
  }
  if (!draft) return { branch: plan.branch, pr: null };
  checkIssues();
  const pr = await openPr(plan.forge, plan.branch, draft, token, ctx.prServices?.request);
  ctx.orchestrator.store.db.raw.prepare('INSERT OR REPLACE INTO thread_pr(thread_id,pr) VALUES(?,?)').run(id, JSON.stringify(pr));
  ctx.orchestrator.waits.prChanged(id);
  ctx.autoMerge.invalidate(id);
  ctx.prWatch.remove(id);
  return { branch: plan.branch, pr };
}
