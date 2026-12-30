import assert from 'node:assert/strict';
import { it } from 'node:test';
import { LOCAL_CONNECTION_SCOPES } from '@marina/contracts';
import { searchIssues, type IssueServices } from '../src/issue-search.ts';
import { dispatch } from '../src/rpc.ts';
import { createApp } from '../src/app.ts';
import { scratch } from '../src/workspace/test-helpers.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';

const input = { provider: 'github', project: 'demo/app', query: '登录' } as const;
function fixture(reply: () => Response) {
  const calls: { url: URL; options: RequestInit; headers: Headers }[] = [];
  const hosts: string[] = [];
  const deps: IssueServices = {
    credential: async host => { hosts.push(host); return host.endsWith('.atlassian.net') ? 'user@example.com:dummy' : 'dummy'; },
    request: async (url, options = {}) => {
      calls.push({ url: new URL(String(url)), options, headers: new Headers(options.headers) });
      return reply();
    },
  };
  return { deps, calls, hosts };
}

it('FR-GIT-08 GitHub 查询只保留指定仓库的工单，剔除 PR，翻页不采用外部地址', async () => {
  const f = fixture(() => Response.json({ total_count: 23, items: [
    { html_url: 'https://github.com/demo/app/issues/2?private=x', title: '登录\n失败', state: 'open', body: 'hidden' },
    { html_url: 'https://github.com/demo/app/issues/3', title: 'PR', pull_request: {} },
    { html_url: 'https://github.com/demo/other/issues/2', title: 'other' },
    { html_url: 'https://example.com/demo/app/issues/3', title: 'fake' },
  ] }, { headers: { link: '<https://example.com/x>; rel="next"' } }));
  const result = await searchIssues(input, f.deps);
  assert.equal(result.next, '2');
  assert.equal(result.incomplete, true);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0]?.title, '登录 失败');
  assert.doesNotMatch(JSON.stringify(result), /private|hidden|dummy/);
  await searchIssues({ ...input, cursor: result.next }, f.deps);
  const call = f.calls[1]!;
  assert.equal(call.url.origin, 'https://api.github.com');
  assert.equal(call.url.searchParams.get('page'), '2');
  assert.equal(call.url.searchParams.get('q'), 'repo:demo/app is:issue "登录" in:title');
  assert.equal(call.headers.get('Authorization'), 'Bearer dummy');
  assert.equal(call.options.redirect, 'error');
});

it('FR-GIT-08 GitLab 支持嵌套群组和不带关键词的浏览', async () => {
  const f = fixture(() => Response.json([{ web_url: 'https://gitlab.com/a/b/c/-/issues/7', title: 'test', state: 'opened' }],
    { headers: { 'x-next-page': '999999' } }));
  const result = await searchIssues({ provider: 'gitlab', project: 'a/b/c', query: '' }, f.deps);
  const call = f.calls[0]!;
  assert.equal(call.url.pathname, '/api/v4/projects/a%2Fb%2Fc/issues');
  assert.equal(call.headers.get('PRIVATE-TOKEN'), 'dummy');
  assert.equal(call.url.searchParams.has('search'), false);
  assert.equal(result.next, '2');
  assert.equal(result.issues[0]?.key, 'a/b/c#7');
});

it('FR-GIT-08 Jira 站点独立凭据、项目范围、状态与分页令牌', async () => {
  const f = fixture(() => Response.json({ issues: [{ key: 'APP-1', fields: { summary: 'Success', status: { name: 'Done' } } },
    { key: 'OTHER-2', fields: { summary: 'other' } }], nextPageToken: 'next' }));
  const result = await searchIssues({ provider: 'jira', project: 'demo.atlassian.net/APP', query: 'abc', cursor: 'old' }, f.deps);
  assert.deepEqual(f.hosts, ['demo.atlassian.net']);
  const call = f.calls[0]!;
  assert.equal(call.url.href, 'https://demo.atlassian.net/rest/api/3/search/jql');
  assert.equal(call.headers.get('Authorization'), 'Basic ' + Buffer.from('user@example.com:dummy').toString('base64'));
  assert.equal(JSON.parse(String(call.options.body)).nextPageToken, 'old');
  assert.match(JSON.parse(String(call.options.body)).jql, /project = "APP" AND summary ~ "abc"/);
  assert.equal(result.issues[0]?.url, 'https://demo.atlassian.net/browse/APP-1');
  assert.equal(result.issues[0]?.state, 'Done');
  assert.equal(result.issues.length, 1);
  assert.equal(result.next, 'next');
});

it('FR-GIT-08 Linear 查询变量和工作区，过滤团队不符的响应', async () => {
  const f = fixture(() => Response.json({ data: { issues: { nodes: [
    { identifier: 'DE-1', url: 'https://linear.app/example/issue/DE-1/login', title: 'test', state: { name: 'Started' } },
    { identifier: 'DE-1', url: 'https://linear.app/example/issue/QA-1', title: 'wrong' },
  ], pageInfo: { hasNextPage: true, endCursor: 'cursor' } } } }));
  const result = await searchIssues({ provider: 'linear', project: 'de', query: 'test' }, f.deps);
  const call = f.calls[0]!;
  assert.equal(call.url.href, 'https://api.linear.app/graphql');
  assert.equal(call.headers.get('Authorization'), 'dummy');
  assert.deepEqual(JSON.parse(String(call.options.body)).variables.filter, { team: { key: { eq: 'DE' } }, title: { containsIgnoreCase: 'test' } });
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0]?.url, 'https://linear.app/example/issue/DE-1');
  assert.equal(result.next, 'cursor');
});

it('FR-GIT-08 非法范围不读凭据，错误响应不暴露令牌或服务端内容', async () => {
  const f = fixture(() => Response.json({ detail: 'private' }, { status: 403 }));
  for (const project of ['example.org/APP', 'example.atlassian.net.evil/PR', 'demo.atlassian.net/APP?foo']) {
    await assert.rejects(searchIssues({ provider: 'jira', project, query: '' }, f.deps), { code: 'invalid_params' });
  }
  await assert.rejects(searchIssues({ ...input, query: 'repo:other/app' }, f.deps), { code: 'invalid_params' });
  assert.equal(f.hosts.length, 0);
  await assert.rejects(searchIssues(input, f.deps), (e: Error) => /403/.test(e.message) && !/private|dummy/.test(e.message));
});

it('FR-GIT-08 本机真实 RPC 仅在点击查询时读取，远端与访客均拒绝', async () => {
  const tmp = scratch('remote-issues');
  const f = fixture(() => Response.json({ items: [] }));
  const app = createApp({ dataDir: tmp.dir, knownBinaries: [] });
  app.ctx.issueServices = f.deps;
  const { url } = await app.listen(0);
  const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  try {
    const base = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
    for (const extra of [{ sessionId: 'remote' }, { restrictToThread: 'guest' }]) {
      await assert.rejects(dispatch(app.ctx, { ...base, ...extra }, 'issue.search', input), { code: 'permission_denied' });
    }
    await client.call('issue.list', {});
    assert.equal(f.calls.length, 0);
    assert.deepEqual(await client.call('issue.search', input), { issues: [], incomplete: false });
    assert.equal(f.calls.length, 1);
  } finally { client.dispose(); await app.close(); tmp.cleanup(); }
});
