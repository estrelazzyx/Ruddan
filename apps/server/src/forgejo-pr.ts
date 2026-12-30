import { randomUUID } from 'node:crypto';
import { RpcError, type PrCheck, type PrComment, type PullRequest } from '@marina/contracts';
import { detectForge, type ForgeRef } from '@marina/git-core';
import { aggregate, clean, readJson, row, type Row } from './pr-data.ts';

// 仅服务进程配置可声明自建实例。远端地址、仓库文件和平台响应均不能扩展这个列表。
function trustedHost(host: string) {
  if (host === 'codeberg.org') return true;
  if (host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host)) return false;
  return (process.env.MARINA_FORGEJO_HOSTS ?? '').split(',').some(value => value.trim().toLowerCase() === host);
}

export function publishingForge(url: string): ForgeRef {
  const forge = detectForge(url);
  if (forge.kind === 'other' && trustedHost(forge.host)) return { ...forge, kind: 'forgejo' };
  return forge;
}

export function forgejoProject(forge: ForgeRef) {
  if (forge.kind !== 'forgejo' || !trustedHost(forge.host) ||
    ![forge.owner, forge.repo].every(s => /^[\w.-]+$/.test(s) && s !== '.' && s !== '..')) return null;
  const project = forge.owner + '/' + forge.repo;
  const origin = 'https://' + forge.host;
  if (forge.webUrl !== origin + '/' + project) return null;
  return { root: origin + '/api/v1/repos/' + project, web: forge.webUrl };
}

export function forgejoTarget(pr: PullRequest) {
  const match = /^(https:\/\/[^/]+\/[^/]+\/[^/]+)\/pulls\/([1-9]\d*)$/.exec(pr.url);
  if (!match) return null;
  const forge = publishingForge(match[1]!);
  if (forge.kind !== 'forgejo') return null;
  const project = forgejoProject(forge);
  if (!project || project.web !== match[1] || match[2] !== pr.id || !Number.isSafeInteger(Number(pr.id))) {
    throw new RpcError('invalid_params', '无法确认 Forgejo 仓库或 PR 编号');
  }
  return { forge, root: project.root, path: '/pulls/' + pr.id };
}

function checkState(state: unknown): PrCheck['status'] {
  switch (state) {
    case 'success': return 'passed';
    case 'error': case 'failure': return 'failed';
    case 'pending': return 'pending';
    case 'skipped': return 'skipped';
    default: return 'unknown';
  }
}

export async function readForgejoPr(pr: PullRequest, target: NonNullable<ReturnType<typeof forgejoTarget>>,
  request: typeof fetch, token: string): Promise<PullRequest> {
  const { root, path } = target;
  const headers = { Accept: 'application/json', Authorization: 'token ' + token };
  const signal = AbortSignal.timeout(30000);
  const get = async (suffix: string) => {
    try {
      const response = await request(root + suffix, { headers, redirect: 'error', signal });
      const data = await readJson(response);
      return { data, next: /rel="?next"?/i.test(response.headers.get('link') ?? ''),
        count: Number(response.headers.get('x-total-count')) };
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw new RpcError('unavailable', '无法同步 Forgejo PR，已保留上次记录');
    }
  };
  const info = row((await get(path)).data);
  if (info.number !== Number(pr.id) || (info.state !== 'open' && info.state !== 'closed')) {
    throw new RpcError('unavailable', 'Forgejo 返回的 PR 编号或状态无效');
  }
  const state = info.merged === true ? 'merged' : info.state;
  const sha = row(info.head).sha;
  const head = typeof sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha) ? sha : null;
  const ref = row(info.base).ref;
  const baseBranch = typeof ref === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.\/-]{0,254}$/u.test(ref) ? ref : undefined;
  const incomplete = new Set<'comments' | 'checks'>();
  let reviewsComplete = true;

  // 合并状态与评审列表支持 page/limit。讨论和单次评审下的行内评论接口不分页。
  async function list(route: string, kind: 'comments' | 'checks', paged: boolean): Promise<Row[]> {
    const items: Row[] = [];
    const markPartial = () => {
      incomplete.add(kind);
      if (paged && kind === 'comments') reviewsComplete = false;
    };
    const pages = paged ? 3 : 1;
    const limit = paged ? 100 : 300;
    for (let page = 1; page <= pages; page++) {
      try {
        const { data, next, count } = await get(route + (paged ? '?limit=100&page=' + page : ''));
        const combined = row(data);
        const values = kind === 'checks' ? combined.statuses : data;
        if (!Array.isArray(values) || values.length > limit || values.some(item => !Object.keys(row(item)).length)) {
          markPartial();
          if (!Array.isArray(values)) break;
        }
        if (kind === 'checks' && (combined.sha || values.length) && combined.sha !== head) {
          incomplete.add('checks');
          break;
        }
        items.push(...values.slice(0, limit).map(row));
        // 只读取页码信号，绝不把凭据发送到响应返回的链接。
        if (!next && !(Math.max(count || 0, Number(combined.total_count) || 0) > items.length)) break;
        if (page === pages || !values.length) { markPartial(); break; }
      } catch {
        markPartial();
        break;
      }
    }
    return items;
  }

  if (!head) incomplete.add('checks');
  const [statuses, discussion, reviews] = await Promise.all([
    head ? list('/commits/' + head + '/status', 'checks', true) : [],
    list('/issues/' + pr.id + '/comments', 'comments', false),
    list(path + '/reviews', 'comments', true),
  ]);
  const checks = statuses.map(item => ({ name: clean(item.context) || 'Status', status: checkState(item.status),
    summary: clean(item.description || item.status, 600) }));
  const comments: PrComment[] = [];
  function addComment(note: Row) {
    const body = clean(note.body, 2000);
    if (!body) return;
    const file = clean(note.path, 400);
    const line = note.position || note.original_position;
    comments.push({ author: clean(row(note.user).login || note.original_author) || '—', body,
      location: file ? file + (Number.isSafeInteger(line) && Number(line) > 0 ? ':' + String(line) : '') : null,
      timestamp: Date.parse(String(note.created_at || note.submitted_at)) || 0 });
  }
  discussion.forEach(addComment);
  const decisions: string[] = [];
  const inline: Row[] = [];
  for (const review of reviews) {
    if (review.state === 'PENDING' || review.state === 'REQUEST_REVIEW' || review.dismissed) continue;
    if (!Number.isSafeInteger(review.id) || Number(review.id) < 1) {
      incomplete.add('comments');
      reviewsComplete = false;
      continue;
    }
    if (review.state === 'APPROVED' || review.state === 'REQUEST_CHANGES') decisions.push(String(review.id));
    addComment(review);
    if (Number(review.comments_count) > 0) inline.push(review);
  }
  // 每个评审单独请求。优先最近的八个，每次至多并发两个。
  if (inline.length > 8) incomplete.add('comments');
  const latest = inline.sort((a,b) => Number(b.id) - Number(a.id)).slice(0, 8);
  for (let i = 0; i < latest.length; i += 2) {
    const batches = await Promise.all(latest.slice(i, i + 2).map(async review => {
      const notes = await list(path + '/reviews/' + String(review.id) + '/comments', 'comments', false);
      if (notes.length !== review.comments_count) incomplete.add('comments');
      return notes;
    }));
    batches.flat().forEach(addComment);
  }
  if (comments.length > 50) incomplete.add('comments');
  comments.sort((a,b) => b.timestamp - a.timestamp);
  return { ...pr, title: clean(info.title, 256) || pr.title, state,
    hasConflicts: state === 'open' && typeof info.mergeable === 'boolean' ? !info.mergeable : null,
    checks: aggregate(checks, incomplete.has('checks')),
    snapshot: { id: randomUUID(), at: Date.now(), head, ...(baseBranch ? { baseBranch } : {}), checks,
      reviewIds: reviewsComplete ? decisions : undefined, comments: comments.slice(0, 50), incomplete: [...incomplete] } };
}
