import { createHash, randomUUID } from 'node:crypto';
import { RpcError, type PullRequest } from '@marina/contracts';
import { redact } from '@marina/git-core';
import { composeSquashMessage, DEFAULT_AGENT_IDENTITIES } from '@marina/pr-flow';
import { readJson, target } from './pr-status.ts';
import type { AppContext } from './rpc.ts';

type Plan = { ticket: string; snapshot: string; digest: string; expires: number; commits: number; removed: number };
const previews = new WeakMap<AppContext, Map<string, Plan>>();

// 只读平台上的 PR 提交，避免将未推送的本地消息加入远端。翻页地址固定，不跟随响应里的 URL。
export async function squashDraft(pr: PullRequest, token: string, request: typeof fetch) {
  const { lab, gitee, bb, root, path } = target(pr);
  if (gitee || bb) throw new RpcError('unsupported', '此平台暂不支持压缩合并');
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (lab) headers['PRIVATE-TOKEN'] = token;
  else headers.Authorization = 'Bearer ' + token;
  const signal = AbortSignal.timeout(30000);
  const commits: string[] = [];
  const ids = new Set<string>();
  let length = 0;
  let previousMore = false;
  try {
    for (let page = 1; page <= 3; page++) {
      const response = await request(root + path + '/commits?per_page=100&page=' + page, { headers, signal, redirect: 'error' });
      const rows = await readJson(response);
      if (!Array.isArray(rows) || rows.length > 100) throw new Error();
      if (!rows.length) {
        if (page === 1 || previousMore) throw new Error();
        break;
      }
      for (const row of rows) {
        const id = lab ? row.id : row.sha;
        const message = lab ? row.message : row.commit?.message;
        if (typeof id !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id) || ids.has(id) ||
          typeof message !== 'string' || !message.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/.test(message)) throw new Error();
        length += message.length;
        if (length > 50000 || commits.length >= 249) throw new RpcError('unsupported', '提交数量或说明过长，无法完整预览压缩合并');
        if (redact(message) !== message) throw new RpcError('conflict', '提交说明中检测到疑似凭据，已停止生成压缩说明');
        ids.add(id);
        commits.push(message);
      }
      const more = /rel="next"/.test(response.headers.get('link') ?? '') || !!response.headers.get('x-next-page');
      if (!more && rows.length < 100) break;
      previousMore = more;
      if (page === 3) throw new Error();
    }
    const head = pr.snapshot?.head;
    if (!head || !ids.has(head)) throw new RpcError('conflict', '提交列表与 PR 分支头不匹配，请重新同步');
    if (lab) commits.reverse();
    const subject = pr.title.replace(/\s+/g, ' ').trim() + ' (#' + pr.id + ')';
    const result = composeSquashMessage({ subject, commits }, 'strip', { agentIdentities: DEFAULT_AGENT_IDENTITIES });
    const digest = createHash('sha256').update(JSON.stringify([pr.url, [...ids], result.text, result.removed])).digest('hex');
    return { digest, subject, text: result.text, commits: commits.length, removed: result.removed.map(t => t.raw) };
  } catch (err) {
    if (err instanceof RpcError) throw err;
    throw new RpcError('unavailable', '无法完整读取 PR 提交说明，请重新同步后再试');
  }
}

export function saveSquash(ctx: AppContext, id: string, snapshot: string, draft: Awaited<ReturnType<typeof squashDraft>>) {
  const entries = previews.get(ctx) ?? new Map<string, Plan>();
  previews.set(ctx, entries);
  for (const [key, plan] of entries) if (plan.expires <= Date.now()) entries.delete(key);
  const ticket = randomUUID();
  entries.set(id, { ticket, snapshot, digest: draft.digest, commits: draft.commits, removed: draft.removed.length, expires: Date.now() + 120000 });
  return { ticket, previewId: draft.digest.slice(0, 12), text: draft.text, commits: draft.commits, removed: draft.removed, identities: [...DEFAULT_AGENT_IDENTITIES] };
}

export function takeSquash(ctx: AppContext, id: string, snapshot: string, ticket: string) {
  const entries = previews.get(ctx);
  const plan = entries?.get(id);
  if (!plan || plan.ticket !== ticket || plan.snapshot !== snapshot || plan.expires <= Date.now()) {
    throw new RpcError('confirmation_required', '请重新预览压缩合并说明');
  }
  entries!.delete(id);
  return plan;
}
