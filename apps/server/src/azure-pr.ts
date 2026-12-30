import { randomUUID } from 'node:crypto';
import { RpcError, type PrCheck, type PrComment, type PullRequest } from '@marina/contracts';
import { detectForge, type ForgeRef } from '@marina/git-core';
import type { Draft } from './forge.ts';
import { aggregate, clean, readJson, row, type Row } from './pr-data.ts';

type Project = { organization: string; web: string; root: string };

export function azureProject(forge: ForgeRef): Project | null {
  if (forge.kind !== 'azure-devops') return null;
  const owner = forge.owner.split('/');
  const ssh = forge.host === 'ssh.dev.azure.com' && owner[0] === 'v3';
  if (owner.length !== 3 || (!ssh && (forge.host !== 'dev.azure.com' || owner[2] !== '_git'))) return null;
  const organization = owner[ssh ? 1 : 0]!.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/.test(organization)) return null;
  try {
    const parts = [owner[ssh ? 2 : 1]!, forge.repo].map(part => decodeURIComponent(part));
    if (parts.some(part => !/^[\p{L}\p{N}_. -]{1,128}$/u.test(part) || part.trim() !== part || part === '.' || part === '..')) return null;
    const [project, repo] = parts.map(encodeURIComponent);
    const base = 'https://dev.azure.com/' + organization + '/' + project;
    return { organization, web: base + '/_git/' + repo, root: base + '/_apis/git/repositories/' + repo };
  } catch { return null; }
}

async function api(project: Project, token: string, request: typeof fetch) {
  const signal = AbortSignal.timeout(30000);
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json',
    Authorization: 'Basic ' + Buffer.from(':' + token).toString('base64') };
  let root = project.root;
  const call = async (path: string, body?: object, method: 'POST' | 'PATCH' = 'POST') => {
    try {
      const response = await request(root + path + (path.includes('?') ? '&' : '?') + 'api-version=7.1', {
        headers, signal, redirect: 'error', ...(body ? { method, body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new RpcError('unavailable', 'Azure DevOps 返回 HTTP ' + response.status + '，请检查项目和令牌权限。');
      }
      const data = row(await readJson(response));
      return { data, more: !!response.headers.get('x-ms-continuationtoken') };
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw new RpcError('unavailable', body ? '无法确定写入结果，请先在 Azure DevOps 核对。' : '读取 Azure DevOps 失败，已保留上次记录。');
    }
  };
  // 名称可含空格。先按名称查仓库，后续地址只接受返回的仓库 GUID。
  const { data } = await call('');
  if (typeof data.id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(data.id)) {
    throw new RpcError('unavailable', '无法确认 Azure DevOps 仓库编号');
  }
  root = root.slice(0, root.lastIndexOf('/') + 1) + data.id;
  return call;
}

export async function openAzurePr(project: Project, branch: string, draft: Draft, token: string, request: typeof fetch): Promise<PullRequest> {
  const post = await api(project, token, request);
  const { data } = await post('/pullrequests', {
    sourceRefName: 'refs/heads/' + branch, targetRefName: 'refs/heads/' + draft.base,
    title: draft.title, description: draft.body,
  });
  const id = data.pullRequestId;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new RpcError('unavailable', '请在 Azure DevOps 核对创建结果，未返回有效 PR 编号');
  return { id: String(id), url: project.web + '/pullrequest/' + id, title: draft.title, state: 'open', checks: 'unknown', hasConflicts: null };
}

export async function azurePrClient(pr: PullRequest, request: typeof fetch, credential: (forge: ForgeRef) => Promise<string>) {
  const match = /^(https:\/\/dev\.azure\.com\/[^/]+\/[^/]+\/_git\/[^/]+)\/pullrequest\/([1-9]\d*)$/.exec(pr.url);
  if (!match || match[2] !== pr.id) throw new RpcError('invalid_params', 'Azure PR 地址无效');
  const forge = detectForge(match[1]!);
  const project = azureProject(forge);
  if (!project || project.web !== match[1]) throw new RpcError('unsupported', 'Azure 仓库地址无效');
  const get = await api(project, await credential(forge), request);
  const path = '/pullRequests/' + pr.id;
  return { call: get, path };
}

export async function readAzurePr(pr: PullRequest, request: typeof fetch, credential: (forge: ForgeRef) => Promise<string>): Promise<PullRequest> {
  const { call: get, path } = await azurePrClient(pr, request, credential);
  const { data } = await get(path);
  const state = data.status === 'active' ? 'open' : data.status === 'completed' ? 'merged' : data.status === 'abandoned' ? 'closed' : null;
  if (!state || String(data.pullRequestId) !== pr.id) throw new RpcError('unavailable', 'Azure PR 编号或状态无效');
  const incomplete = new Set<'checks' | 'comments'>();
  async function list(route: string, kind: 'checks' | 'comments', requireComplete = false): Promise<Row[]> {
    try {
      const { data, more } = await get(route);
      if (!Array.isArray(data.value)) throw new Error();
      const items = data.value.slice(0, 300).map(row);
      if (more || data.value.length > 300 || Number(data.count) > items.length || items.some(x => !Object.keys(x).length)) {
        incomplete.add(kind);
        if (requireComplete) return [];
      }
      return items;
    } catch { incomplete.add(kind); return []; }
  }
  const [versions, threads, statuses] = await Promise.all([
    list(path + '/iterations', 'checks', true), list(path + '/threads', 'comments'), list(path + '/statuses', 'checks'),
  ]);
  const latest = versions.every(v => Number.isSafeInteger(v.id) && Number(v.id) > 0)
    ? versions.sort((a,b) => Number(b.id) - Number(a.id))[0] : undefined;
  const sha = row(latest?.sourceRefCommit).commitId;
  const head = typeof sha === 'string' && /^[\da-f]{40}$/i.test(sha) ? sha : null;
  if (!head) incomplete.add('checks');
  const checks: PrCheck[] = [];
  function addChecks(entries: Row[], iteration: boolean) {
    const seen = new Set<string>();
    for (const item of entries.sort((a,b) => Date.parse(String(b.updatedDate)) - Date.parse(String(a.updatedDate))
      || Number(b.id) - Number(a.id))) {
      if (iteration && item.iterationId && item.iterationId !== latest?.id) continue;
      const context = row(item.context);
      const name = [clean(context.genre), clean(context.name)].filter(Boolean).join(' / ');
      if (!name) { incomplete.add('checks'); continue; }
      const key = JSON.stringify([context.genre, context.name]);
      if (seen.has(key)) continue;
      seen.add(key);
      const status = item.state === 'succeeded' ? 'passed' : item.state === 'failed' || item.state === 'error' ? 'failed'
        : item.state === 'pending' ? 'pending' : item.state === 'notApplicable' ? 'skipped' : 'unknown';
      checks.push({ name, status, summary: clean(item.description || item.state, 600) });
    }
  }
  addChecks(statuses, true);
  if (head) {
    const commits = await list('/commits/' + head + '/statuses?latestOnly=true&top=300', 'checks');
    if (commits.length === 300) incomplete.add('checks');
    addChecks(commits, false);
  }
  const comments: PrComment[] = [];
  for (const thread of threads) {
    if (thread.isDeleted) continue;
    if (!Array.isArray(thread.comments)) { incomplete.add('comments'); continue; }
    const pos = row(thread.threadContext);
    const file = clean(pos.filePath, 400);
    const line = row(pos.rightFileStart ?? pos.leftFileStart).line;
    for (const note of thread.comments.map(row)) {
      if (note.isDeleted || note.commentType !== 'text') continue;
      const body = clean(note.content, 2000);
      if (body) comments.push({ body, author: clean(row(note.author).displayName) || '—',
        location: file ? file + (Number.isSafeInteger(line) ? ':' + String(line) : '') : null,
        timestamp: Date.parse(String(note.publishedDate)) || 0 });
    }
  }
  if (comments.length > 50) incomplete.add('comments');
  comments.sort((a,b) => b.timestamp - a.timestamp);
  const baseBranch = /^refs\/heads\/([\p{L}\p{N}_][\p{L}\p{N}_.\/-]{0,254})$/u.exec(String(data.targetRefName))?.[1];
  const same = head && row(data.lastMergeSourceCommit).commitId === head;
  return { ...pr, title: clean(data.title, 256) || pr.title, state, checks: aggregate(checks, incomplete.has('checks')),
    hasConflicts: same && data.mergeStatus === 'conflicts' ? true : same && data.mergeStatus === 'succeeded' ? false : null,
    snapshot: { id: randomUUID(), at: Date.now(), head, ...(baseBranch ? { baseBranch } : {}), checks,
      comments: comments.slice(0, 50), incomplete: [...incomplete] } };
}
