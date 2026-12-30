import { createHash } from 'node:crypto';
import { RpcError, type PrEdit, type PrText, type PullRequest } from '@marina/contracts';
import { redact } from '@marina/git-core';
import { azurePrClient } from './azure-pr.ts';
import { bitbucketAuth, platformToken } from './forge.ts';
import { forgejoTarget } from './forgejo-pr.ts';
import { readJson, row, type Row } from './pr-data.ts';
import { target } from './pr-status.ts';

type Kind = 'github' | 'gitlab' | 'gitee' | 'bitbucket' | 'forgejo' | 'azure';
type Call = (suffix: string, body?: object, method?: 'POST' | 'PATCH' | 'PUT') => Promise<Row>;

export function hashText(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

export function safePrText(value: string) {
  return redact(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
}

// 仅从线程已保存的规范链接选择平台和仓库。返回的写入方法不接受外部路径或平台参数。
async function channel(pr: PullRequest, request: typeof fetch, credential: typeof platformToken) {
  if (pr.url.startsWith('https://dev.azure.com/')) {
    const azure = await azurePrClient(pr, request, credential);
    const call: Call = async (suffix, body, method) => {
      if (method === 'PUT') throw new RpcError('unsupported', 'Azure 不支持此操作');
      const { data, more } = await azure.call(azure.path + suffix, body, method);
      if (more) throw new RpcError('conflict', '无法核对全部 Azure 迭代，请重新同步');
      return data;
    };
    return { kind: 'azure' as const, call };
  }
  const { forge, root, path } = forgejoTarget(pr) ?? target(pr);
  const kind = forge.kind;
  if (kind === 'other' || kind === 'azure-devops') throw new RpcError('unsupported', '暂不支持此站点');
  const token = await credential(forge);
  const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': 'application/json' };
  if (kind === 'gitlab') headers['PRIVATE-TOKEN'] = token;
  else if (kind === 'bitbucket') headers.Authorization = bitbucketAuth(token);
  else headers.Authorization = (kind === 'github' ? 'Bearer ' : 'token ') + token;
  const call: Call = async (suffix, body, method = 'POST') => {
    const resource = suffix === '/issue-comment' ? '/issues/' + pr.id + '/comments' : path + suffix;
    try {
      const response = await request(root + resource, { headers, redirect: 'error', signal: AbortSignal.timeout(30000),
        ...(body ? { method, body: JSON.stringify(body) } : {}) });
      return row(await readJson(response));
    } catch {
      throw new RpcError('unavailable', body ? '未确认写入结果，请先到平台核对，避免重复操作' : '无法读取 PR 正文，请检查网络和平台权限');
    }
  };
  return { kind, call };
}

function describe(kind: Kind, info: Row) {
  if (kind === 'azure') return { number: info.pullRequestId, open: info.status === 'active',
    sha: row(info.lastMergeSourceCommit).commitId, base: String(info.targetRefName).replace(/^refs\/heads\//, ''), body: info.description };
  if (kind === 'gitlab') return { number: info.iid, open: info.state === 'opened', sha: info.sha, base: info.target_branch, body: info.description };
  if (kind === 'bitbucket') return { number: info.id, open: info.state === 'OPEN',
    sha: row(row(info.source).commit).hash, base: row(row(info.destination).branch).name, body: info.description };
  return { number: info.number, open: info.state === 'open' && info.merged !== true,
    sha: row(info.head).sha, base: row(info.base).ref, body: info.body };
}

async function write(kind: Kind, call: Call, edit: PrEdit, original: PrText, id: string) {
  let result: Row;
  if (edit.action === 'comment') {
    switch (kind) {
      case 'azure':
        result = await call('/threads', { comments: [{ parentCommentId: 0, content: edit.body, commentType: 1 }], status: 1 });
        break;
      case 'gitlab': result = await call('/notes', { body: edit.body }); break;
      case 'bitbucket': result = await call('/comments', { content: { raw: edit.body } }); break;
      case 'gitee': result = await call('/comments', { body: edit.body }); break;
      default: result = await call('/issue-comment', { body: edit.body });
    }
    if (Number.isSafeInteger(result.id) && Number(result.id) > 0) return;
  } else {
    const field = ['gitlab', 'bitbucket', 'azure'].includes(kind) ? 'description' : 'body';
    const payload = { ...(edit.title !== original.title ? { title: edit.title } : {}),
      ...(edit.body !== original.body ? { [field]: edit.body } : {}) };
    result = await call('', payload, kind === 'gitlab' || kind === 'bitbucket' ? 'PUT' : 'PATCH');
    const changed = describe(kind, result);
    if (String(changed.number) === id && (edit.title === original.title || result.title === edit.title) &&
      (edit.body === original.body || (changed.body === null ? '' : changed.body) === edit.body)) return;
  }
  throw new RpcError('unavailable', '平台没有返回预期结果，请先核对实际结果，避免重复发布');
}

export async function openPrText(pr: PullRequest, request: typeof fetch = fetch, credential = platformToken) {
  const { call, kind } = await channel(pr, request, credential);
  const info = await call('');
  const data = describe(kind, info);
  if (kind === 'azure') {
    const iterations = await call('/iterations');
    const items = Array.isArray(iterations.value) ? iterations.value.map(row) : [];
    if (!items.length || Number(iterations.count) > items.length || items.some(item => !Number.isSafeInteger(item.id))) {
      throw new RpcError('conflict', '无法核对最新迭代，请重新同步');
    }
    const latest = items.sort((a,b) => Number(b.id) - Number(a.id))[0];
    data.sha = row(latest?.sourceRefCommit).commitId;
  }
  if (String(data.number) !== pr.id || !data.open || !pr.snapshot?.head || pr.snapshot.head !== data.sha ||
    !pr.snapshot.baseBranch || data.base !== pr.snapshot.baseBranch) {
    throw new RpcError('conflict', 'PR 已关闭或提交、目标分支发生变化，请重新同步');
  }
  if (typeof info.title !== 'string' || (data.body !== null && typeof data.body !== 'string')) {
    throw new RpcError('unavailable', '无法核对完整 PR 标题和正文');
  }
  const raw = data.body ?? '';
  const title = safePrText(info.title).slice(0, 256);
  const body = safePrText(raw).slice(0, 50000);
  const version = hashText([pr.url, data.sha, data.base, info.title, raw]);
  const document: PrText = { title, body, version, editable: title === info.title && body === raw };
  return { document, publish: (edit: PrEdit) => write(kind, call, edit, document, pr.id) };
}
