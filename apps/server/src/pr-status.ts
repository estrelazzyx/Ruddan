import { randomUUID } from 'node:crypto';
import { RpcError, type PrCheck, type PrComment, type PullRequest } from '@marina/contracts';
import { detectForge } from '@marina/git-core';
import { aggregate, clean, readJson, row, type Row } from './pr-data.ts';
import { forgejoTarget, readForgejoPr } from './forgejo-pr.ts';
import { readAzurePr } from './azure-pr.ts';
import { bitbucketAuth, bitbucketRoot, platformToken, supportedForge } from './forge.ts';

export { readJson } from './pr-data.ts';

export function target(pr: PullRequest) {
  if (pr.url.startsWith('https://dev.azure.com/') || forgejoTarget(pr)) throw new RpcError('unsupported', '此平台暂不支持合并');
  // 仅从已保存的 PR 链接还原仓库，不接受调用方给出的 API 主机、路径或翻页链接。
  const match = /^https:\/\/(github\.com|gitlab\.com|gitee\.com|bitbucket\.org)\/(.+)\/(pull|pulls|pull-requests|-\/merge_requests)\/([1-9]\d*)$/.exec(pr.url);
  if (!match || match[4] !== pr.id) throw new RpcError('invalid_params', 'PR 地址无效');
  const forge = detectForge('https://' + match[1] + '/' + match[2]);
  const lab = forge.kind === 'gitlab';
  const gitee = forge.kind === 'gitee';
  const bb = forge.kind === 'bitbucket';
  if (!supportedForge(forge) || match[3] !== (bb ? 'pull-requests' : lab ? '-/merge_requests' : gitee ? 'pulls' : 'pull')
    || forge.webUrl !== 'https://' + match[1] + '/' + match[2]) throw new RpcError('unsupported', '无法识别 PR 所属仓库');
  const project = forge.owner + '/' + forge.repo;
  const root = bb ? bitbucketRoot + project : lab ? 'https://gitlab.com/api/v4/projects/' + encodeURIComponent(project)
    : (gitee ? 'https://gitee.com/api/v5' : 'https://api.github.com') + '/repos/' + project;
  return { forge, lab, gitee, bb, root, path: (bb ? '/pullrequests/' : lab ? '/merge_requests/' : '/pulls/') + pr.id };
}

function checkStatus(value: unknown): PrCheck['status'] {
  switch (value) {
    case 'passed': case 'success': return 'passed';
    case 'skipped': case 'neutral': return 'skipped';
    case 'failure': case 'failed': case 'error': case 'timed_out': case 'canceled': case 'cancelled':
    case 'action_required': case 'startup_failure': case 'stale': return 'failed';
    case 'in_progress': case 'pending': case 'queued': case 'running': case 'waiting': case 'created':
    case 'preparing': case 'scheduled': case 'manual': case 'requested': case 'waiting_for_resource': return 'pending';
    default: return 'unknown';
  }
}

function conflict(info: Row, lab: boolean): boolean | null {
  if (lab) {
    if (info.detailed_merge_status === 'conflict' || info.has_conflicts === true) return true;
    if (['checking', 'preparing', 'unchecked'].includes(String(info.detailed_merge_status))) return null;
    return info.has_conflicts === false && !!info.detailed_merge_status ? false : null;
  }
  if (info.mergeable_state === 'dirty') return true;
  return typeof info.mergeable === 'boolean' ? !info.mergeable : null;
}

type MergeGate = NonNullable<PullRequest['snapshot']>['mergeGate'];
function githubGate(pr: Row, base: string | undefined, complete: boolean): MergeGate {
  if (!base || base !== pr.baseRefName || pr.state !== 'OPEN') return undefined;
  if (pr.autoMergeRequest || pr.isDraft || pr.isInMergeQueue || pr.reviewDecision === 'CHANGES_REQUESTED' ||
    pr.mergeStateStatus === 'DIRTY') return 'blocked';
  if (pr.autoMergeRequest !== null || pr.isDraft !== false || pr.isInMergeQueue !== false ||
    (!complete && pr.statusCheckRollup !== null)) return undefined;
  if (pr.reviewDecision === 'REVIEW_REQUIRED') return 'waiting';
  if (pr.reviewDecision !== null && pr.reviewDecision !== 'APPROVED') return undefined;
  if (pr.mergeStateStatus === 'CLEAN' || pr.mergeStateStatus === 'HAS_HOOKS') return 'ready';
  return ['BLOCKED', 'BEHIND', 'UNSTABLE', 'UNKNOWN'].includes(String(pr.mergeStateStatus)) ? 'waiting' : undefined;
}

function gitlabGate(info: Row, head: string | null): MergeGate {
  if (info.draft || info.work_in_progress || info.merge_when_pipeline_succeeds || info.has_conflicts ||
    ['conflict', 'draft_status', 'requested_changes', 'not_open'].includes(String(info.detailed_merge_status))) return 'blocked';
  if (!head || info.draft !== false || info.merge_when_pipeline_succeeds !== false ||
    (info.head_pipeline !== null && row(info.head_pipeline).sha !== head)) return undefined;
  return info.detailed_merge_status === 'mergeable' ? 'ready' : info.detailed_merge_status ? 'waiting' : undefined;
}

// GitHub 的普通 PR 响应没有必需检查标记。只在平台确认同一提交且上下文完整时报告通过。
async function githubSignals(request: typeof fetch, headers: Record<string, string>, signal: AbortSignal,
  owner: string, name: string, number: number, head: string, base: string | undefined) {
  const query = `query Watch($owner:String!, $name:String!, $number:Int!) {
    repository(owner:$owner, name:$name) { pullRequest(number:$number) {
      headRefOid baseRefName state isDraft isInMergeQueue autoMergeRequest { enabledAt }
      mergeStateStatus reviewDecision statusCheckRollup { contexts(first:100) {
        pageInfo { hasNextPage } nodes {
          ... on CheckRun { isRequired(pullRequestNumber:$number) conclusion }
          ... on StatusContext { isRequired(pullRequestNumber:$number) state }
        }
      } }
    } }
  }`;
  try {
    const response = await request('https://api.github.com/graphql', {
      method: 'POST', redirect: 'error', signal, headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { owner, name, number } }),
    });
    const result = row(await readJson(response));
    const pr = row(row(row(result.data).repository).pullRequest);
    if (result.errors || pr.headRefOid !== head) return {};
    const contexts = row(row(pr.statusCheckRollup).contexts);
    const nodes = Array.isArray(contexts.nodes) ? contexts.nodes.map(row) : [];
    const required = nodes.filter(n => n.isRequired === true);
    const complete = Array.isArray(contexts.nodes) && row(contexts.pageInfo).hasNextPage === false && nodes.every(n => typeof n.isRequired === 'boolean');
    return {
      mergeGate: githubGate(pr, base, complete),
      inMergeQueue: typeof pr.isInMergeQueue === 'boolean' ? pr.isInMergeQueue : undefined,
      requiredPassed: complete && required.length ? required.every(n => (n.conclusion ?? n.state) === 'SUCCESS') : undefined,
    };
  } catch { return {}; }
}

export async function readPr(pr: PullRequest, request: typeof fetch = fetch, credential = platformToken): Promise<PullRequest> {
  if (pr.url.startsWith('https://dev.azure.com/')) return readAzurePr(pr, request, credential);
  const forgejo = forgejoTarget(pr);
  if (forgejo) return readForgejoPr(pr, forgejo, request, await credential(forgejo.forge));
  const { forge, root, path, lab, gitee, bb } = target(pr);
  const token = await credential(forge);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (lab) headers['PRIVATE-TOKEN'] = token;
  else if (bb) headers.Authorization = bitbucketAuth(token);
  else headers.Authorization = (gitee ? 'token ' : 'Bearer ') + token;
  const signal = AbortSignal.timeout(30000);
  const get = async (suffix: string) => {
    try {
      const response = await request(root + suffix, { headers, redirect: 'error', signal });
      const data = await readJson(response);
      const more = /rel="next"/.test(response.headers.get('link') ?? '') || !!response.headers.get('x-next-page');
      return { data, more };
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw new RpcError('unavailable', '无法读取 PR，已保留上次记录。请检查网络和平台权限。');
    }
  };
  const data = row((await get(path)).data);
  const info: Row = bb ? {
    number: data.id, title: data.title,
    state: data.state === 'OPEN' ? 'open' : data.state === 'MERGED' ? 'merged'
      : data.state === 'DECLINED' || data.state === 'SUPERSEDED' ? 'closed' : null,
    head: { sha: row(row(data.source).commit).hash },
    base: { ref: row(row(data.destination).branch).name },
  } : data;
  if (String(lab ? info.iid : info.number) !== pr.id || !['open', 'opened', 'closed', 'merged'].includes(String(info.state))) {
    throw new RpcError('unavailable', '平台返回的 PR 编号或状态无效');
  }
  const state = info.merged === true || info.merged_at || info.state === 'merged' ? 'merged' : info.state === 'closed' ? 'closed' : 'open';
  const sha = lab ? info.sha : row(info.head).sha;
  const head = typeof sha === 'string' && /^[a-f0-9]{40,64}$/i.test(sha) ? sha : null;
  const base = lab ? info.target_branch : row(info.base).ref;
  const baseBranch = typeof base === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.\/-]{0,254}$/u.test(base) ? base : undefined;
  const incomplete = new Set<'comments' | 'checks'>();
  async function list(route: string, kind: 'comments' | 'checks', field?: string): Promise<Row[]> {
    const result: Row[] = [];
    const routeWithSize = route + (route.includes('?') ? '&' : '?') + (bb ? 'pagelen=100' : 'per_page=100');
    // 只认平台的“还有下一页”信号，自己拼页码，凭据不能跟随平台返回的 URL。
    for (let page = 1; page <= 3; page++) {
      try {
        const { data, more: headerMore } = await get(routeWithSize + '&page=' + page);
        const more = bb ? !!row(data).next : headerMore;
        const values = bb ? row(data).values : field && !Array.isArray(data) ? row(data)[field] : data;
        if (!Array.isArray(values)) throw new Error();
        if (values.length > 100 || values.some(v => !Object.keys(row(v)).length)) incomplete.add(kind);
        result.push(...values.slice(0, 100).map(row));
        const count = Number(bb ? row(data).size : row(data).total_count);
        if (!more && !(count > result.length)) return result;
        if (page === 3 || values.length === 0 || (!more && values.length < 100)) {
          incomplete.add(kind);
          break;
        }
      } catch {
        incomplete.add(kind);
        break;
      }
    }
    return result;
  }
  const checks: PrCheck[] = [];
  const checkTasks = async () => {
    if (!head) { incomplete.add('checks'); return; }
    if (lab) {
      const pipeline = row(info.head_pipeline);
      if (pipeline.sha && pipeline.sha !== head) { incomplete.add('checks'); return; }
      if (pipeline.status) {
        checks.push({ name: 'Pipeline #' + String(pipeline.id ?? ''), status: checkStatus(pipeline.status), summary: clean(pipeline.status) });
      } else if (info.head_pipeline !== null) incomplete.add('checks');
      return;
    }
    if (bb) {
      const statuses = await list('/commit/' + head + '/statuses', 'checks');
      for (const status of statuses) {
        const hash = row(status.commit).hash;
        if (hash && hash !== head) { incomplete.add('checks'); continue; }
        const value = status.state === 'SUCCESSFUL' ? 'passed' : status.state === 'INPROGRESS' ? 'pending'
          : status.state === 'FAILED' || status.state === 'STOPPED' ? 'failed' : 'unknown';
        checks.push({ name: clean(status.name || status.key) || 'Build', status: value,
          summary: clean(status.description || status.state, 600) });
      }
      return;
    }
    const commit = '/commits/' + head;
    const [runs, statuses] = await Promise.all([list(commit + '/check-runs', 'checks', 'check_runs'),
      gitee ? [] : list(commit + '/status', 'checks', 'statuses')]);
    for (const run of runs) {
      if (run.head_sha && run.head_sha !== head) { incomplete.add('checks'); continue; }
      const output = row(run.output);
      checks.push({ name: clean(run.name) || 'Check', status: checkStatus(run.conclusion ?? run.status),
        summary: clean(output.summary || output.title || run.conclusion || run.status, 600) });
    }
    for (const status of statuses) {
      if (status.sha && status.sha !== head) { incomplete.add('checks'); continue; }
      checks.push({ name: clean(status.context) || 'Status', status: checkStatus(status.state),
        summary: clean(status.description || status.state, 600) });
    }
  };
  const routes = lab ? [path + '/notes?order_by=created_at&sort=desc'] : gitee || bb ? [path + '/comments']
    : ['/issues/' + pr.id + '/comments?sort=created&direction=desc', path + '/comments?sort=created&direction=desc', path + '/reviews'];
  const [batches, signals] = await Promise.all([
    Promise.all(routes.map(route => list(route, 'comments'))),
    !lab && !gitee && !bb && head && state === 'open'
      ? githubSignals(request, headers, signal, forge.owner, forge.repo, Number(pr.id), head, baseBranch)
      : lab && state === 'open' ? { mergeGate: gitlabGate(info, head) } : {},
    checkTasks(),
  ]);
  const reviewIds = batches[2] && !incomplete.has('comments') ? batches[2]
    .filter(note => (note.state === 'APPROVED' || note.state === 'CHANGES_REQUESTED') && Number.isSafeInteger(note.id))
    .map(note => String(note.id)) : undefined;
  const comments: PrComment[] = [];
  for (const item of batches.flat()) {
    if (item.system || (bb && item.deleted)) continue;
    const note: Row = bb ? {
      body: row(item.content).raw, user: { name: row(item.user).display_name },
      path: row(item.inline).path, line: row(item.inline).to ?? row(item.inline).from, created_at: item.created_on,
    } : item;
    const body = clean(note.body, 2000);
    if (!body) continue;
    const user = row(note.user ?? note.author);
    const pos = row(note.position);
    const file = clean(note.path || pos.new_path || pos.old_path, 400);
    const line = note.line ?? note.original_line ?? pos.new_line ?? pos.old_line;
    comments.push({ author: clean(user.login || user.username || user.name) || '—', body,
      location: file ? file + (Number.isSafeInteger(line) ? ':' + String(line) : '') : null,
      timestamp: Date.parse(String(note.created_at || note.submitted_at)) || 0 });
  }
  if (comments.length > 50) incomplete.add('comments');
  comments.sort((a,b) => b.timestamp - a.timestamp);
  return { ...pr, title: clean(info.title, 256) || pr.title, state, hasConflicts: bb ? null : conflict(info, lab),
    checks: aggregate(checks, incomplete.has('checks')),
    snapshot: { id: randomUUID(), at: Date.now(), head, ...(baseBranch ? { baseBranch } : {}), checks, ...signals, reviewIds, comments: comments.slice(0, 50), incomplete: [...incomplete] } };
}
