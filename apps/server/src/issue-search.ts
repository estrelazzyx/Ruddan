import { RpcError, type RpcParams, type RpcResult } from '@marina/contracts';
import { redact } from '@marina/git-core';
import { serviceCredential } from './forge.ts';
import { issueRef } from './issues.ts';
import { invalid, isRecord, optionalText, recordOf } from './params.ts';
import { readJson } from './pr-status.ts';

export type IssueServices = { request: typeof fetch; credential: typeof serviceCredential };
type Results = RpcResult<'issue.search'>;
const size = 20;
const row = (item: unknown) => isRecord(item) ? item : {};
const clean = (value: unknown, max: number) => typeof value === 'string'
  ? redact(value).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max) : '';

const linearQuery = `query BrowseIssues($filter: IssueFilter!, $after: String) {
  issues(first: 20, after: $after, filter: $filter) {
    nodes { identifier title url state { name } }
    pageInfo { hasNextPage endCursor }
  }
}`;

// 项目格式决定请求范围，客户端和上页响应均不能提供 API 地址。
export async function searchIssues(input: RpcParams<'issue.search'>,
  deps: IssueServices = { request: fetch, credential: serviceCredential }): Promise<Results> {
  const params = recordOf(input);
  const { provider, project, query } = params;
  if (typeof project !== 'string' || !project || project.length > 200 || typeof query !== 'string' ||
    query.length > 100 || !/^[\p{L}\p{M}\p{N} ._-]*$/u.test(query)) invalid('请核对项目和关键词，仅支持文字、数字、空格、点、横线和下划线');
  const cursor = optionalText(params, 'cursor', 4096);
  const keyword = query.trim();
  const results: Results = { issues: [], incomplete: false };
  const headers: Record<string, string> = { Accept: 'application/json' };
  let url: string;
  let body: string | undefined;
  let page = 1;
  let site = '';
  let key = '';
  if (provider === 'github' || provider === 'gitlab') {
    const segments = project.split('/');
    if (segments.length < 2 || (provider === 'github' && segments.length !== 2) ||
      !segments.every(s => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(s))) invalid('请使用 owner/repo 或 GitLab 群组/项目');
    if (cursor && !/^[1-9]\d{0,3}$/.test(cursor)) invalid('无效页码');
    page = Number(cursor ?? 1);
    const search = new URLSearchParams({ page: String(page), per_page: String(size), sort: 'updated', order: 'desc' });
    if (provider === 'github') {
      search.set('q', 'repo:' + project + ' is:issue' + (keyword ? ' "' + keyword + '" in:title' : ''));
      url = 'https://api.github.com/search/issues?' + search;
      headers.Authorization = 'Bearer ' + await deps.credential('github.com', 'gh');
    } else {
      search.delete('order');
      search.set('order_by', 'updated_at');
      search.set('sort', 'desc');
      search.set('scope', 'all');
      if (keyword) { search.set('search', keyword); search.set('in', 'title'); }
      url = 'https://gitlab.com/api/v4/projects/' + encodeURIComponent(project) + '/issues?' + search;
      headers['PRIVATE-TOKEN'] = await deps.credential('gitlab.com', 'glab');
    }
  } else if (provider === 'jira') {
    const match = /^([a-z0-9][a-z0-9-]{0,61}[a-z0-9]?\.atlassian\.net)\/([A-Z][A-Z0-9]{1,11})$/i.exec(project);
    if (!match) invalid('Jira 项目格式应为 site.atlassian.net/PROJ');
    site = match[1]!.toLowerCase();
    key = match[2]!.toUpperCase();
    url = 'https://' + site + '/rest/api/3/search/jql';
    const auth = await deps.credential(site, null);
    if (!/^[^:\s]+@[^:\s]+:\S+$/.test(auth)) throw new RpcError('unavailable', 'Jira 凭据格式应为邮箱:API令牌');
    headers.Authorization = 'Basic ' + Buffer.from(auth).toString('base64');
    const jql = 'project = "' + key + '"' + (keyword ? ' AND summary ~ "' + keyword + '"' : '') + ' ORDER BY updated DESC';
    body = JSON.stringify({ jql, fields: ['summary', 'status'], maxResults: size, nextPageToken: cursor });
  } else if (provider === 'linear') {
    if (!/^[a-z][a-z0-9]{1,11}$/i.test(project)) invalid('请填写 Linear 团队编号前缀，如 TEAM');
    key = project.toUpperCase();
    url = 'https://api.linear.app/graphql';
    headers.Authorization = await deps.credential('linear.app', null);
    const filter = { team: { key: { eq: key } }, ...(keyword ? { title: { containsIgnoreCase: keyword } } : {}) };
    body = JSON.stringify({ query: linearQuery, variables: { filter, after: cursor } });
  } else invalid('未知工单平台');

  if (body) headers['Content-Type'] = 'application/json';
  try {
    const response = await deps.request(url, { headers, redirect: 'error', signal: AbortSignal.timeout(20000),
      ...(body ? { method: 'POST', body } : {}) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new RpcError('unavailable', '平台查询工单失败，HTTP ' + response.status + '。请检查登录、项目权限或限流状态。');
    }
    const data = await readJson(response);
    const root = row(data);
    const linear = row(row(root.data).issues);
    if (provider === 'linear' && root.errors) throw new Error();
    const rows = provider === 'github' ? root.items : provider === 'gitlab' ? data : provider === 'jira' ? root.issues : linear.nodes;
    if (!Array.isArray(rows) || rows.length > size) throw new Error();
    const seen = new Set<string>();
    for (const item of rows) {
      const entry = row(item);
      let link: unknown;
      let title = entry.title;
      let state = entry.state;
      if (provider === 'github') {
        if (entry.pull_request) continue;
        link = entry.html_url;
      } else if (provider === 'gitlab') link = entry.web_url;
      else if (provider === 'jira') {
        link = 'https://' + site + '/browse/' + String(entry.key);
        title = row(entry.fields).summary;
        state = row(row(entry.fields).status).name;
      } else {
        link = entry.url;
        state = row(entry.state).name;
      }
      const ref = issueRef(link);
      const label = clean(title, 256);
      if (!ref || !label || ref.provider !== provider || (key ? !ref.key.startsWith(key + '-') :
        ref.host !== provider + '.com' || !ref.key.toLowerCase().startsWith(project.toLowerCase() + '#')) ||
        (provider === 'linear' && (ref.host !== 'linear.app' || ref.key !== entry.identifier))) {
        results.incomplete = true;
        continue;
      }
      if (!seen.has(ref.url)) results.issues.push({ ...ref, title: label, state: clean(state, 60) });
      seen.add(ref.url);
    }
    if (provider === 'github' || provider === 'gitlab') {
      const more = /rel="next"/.test(response.headers.get('link') ?? '') || !!response.headers.get('x-next-page') ||
        (provider === 'github' && Number(root.total_count) > page * size);
      if (more && page < (provider === 'github' ? 50 : 9999)) results.next = String(page + 1);
      else if (more) results.incomplete = true;
      if (root.incomplete_results) results.incomplete = true;
    } else {
      const info = row(linear.pageInfo);
      const next = provider === 'jira' ? root.nextPageToken : info.hasNextPage ? info.endCursor : null;
      if (typeof next === 'string' && next && next !== cursor && next.length <= 4096) results.next = next;
      else if (provider === 'jira' ? root.isLast === false : info.hasNextPage === true) results.incomplete = true;
    }
    return results;
  } catch (err) {
    if (err instanceof RpcError) throw err;
    throw new RpcError('unavailable', '未能读取工单，请检查网络、平台授权和项目范围');
  }
}
