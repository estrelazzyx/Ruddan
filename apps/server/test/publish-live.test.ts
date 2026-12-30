import { LOCAL_CONNECTION_SCOPES } from '@marina/contracts';
import { dispatch } from '../src/rpc.ts';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { join } from 'node:path';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { detectForge } from '@marina/git-core';
import { createApp } from '../src/app.ts';
import { readPr } from '../src/pr-status.ts';
import { openPr } from '../src/forge.ts';
import { listAudit } from '../src/permissions/audit.ts';
import { git, makeRepo, scratch, write } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';

async function fixture() {
  const tmp = scratch('publish');
  const repo = makeRepo(tmp.dir);
  git(repo, ['switch', '-qc', 'feature/item']);
  const bare = join(tmp.dir, 'remote.git');
  git(repo, ['init', '-q', '--bare', bare]);
  git(repo, ['remote', 'add', 'origin', bare]);
  const boot = async () => {
    const app = createApp({ dataDir: tmp.dir, adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [] });
    const { url } = await app.listen(0);
    const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    return { app, client, async close() { client.dispose(); await app.close(); } };
  };
  let server = await boot();
  const { thread } = await server.client.call('thread.create', { driverId: 'fake', cwd: repo, command: [process.execPath] });
  const threadId = thread.id;
  const target = { threadId, remote: 'origin', expectedBranch: 'feature/item', expectedHead: git(repo, ['rev-parse', 'HEAD']).trim() };
  return { repo, bare, target, threadId, dir: tmp.dir, get client() { return server.client; }, get ctx() { return server.app.ctx; },
    audit: () => listAudit(server.app.orchestrator.store.db, threadId),
    async restart() { await server.close(); server = await boot(); },
    async close() { await server.close(); tmp.cleanup(); } };
}

it('FR-GIT-01 FR-PRM-07 FR-SEC-15 推送到本地裸库，单次审批绑定提交、钩子与远端，拒绝和确认均留痕', async () => {
  const f = await fixture();
  try {
    const { repo, bare, target, threadId, client } = f;
    const hook = join(repo, '.git/hooks/pre-push');
    const marker = join(f.dir, 'called');
    git(repo, ['config', 'core.hooksPath', join(repo, '.git/hooks')]);
    write(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    const plan = () => client.call('git.publishPlan', target);
    const push = (ticket: string) => client.call('git.push', { threadId, ticket });
    const first = await plan();
    assert.deepEqual(first.hooks, [hook]);
    assert.equal(first.destination, bare);
    await client.call('git.cancelPublish', { threadId, ticket: first.ticket });
    await assert.rejects(push(first.ticket), { code: 'confirmation_required' });
    await assert.rejects(push((await plan()).ticket), { code: 'unavailable' });
    const old = await plan();
    write(hook, '#!/bin/sh\necho ran >> "' + marker + '"\n');
    await assert.rejects(push(old.ticket), { code: 'conflict' });
    assert.equal(existsSync(marker), false);
    const moved = await plan();
    git(repo, ['remote', 'set-url', '--push', 'origin', bare + '/other']);
    await assert.rejects(push(moved.ticket), { code: 'conflict' });
    git(repo, ['remote', 'set-url', '--push', 'origin', bare]);
    write(join(repo, 'pending.txt'), 'keep local');
    const latest = await plan();
    assert.equal(latest.dirty, true);
    assert.deepEqual(await push(latest.ticket), { branch: 'feature/item' });
    assert.equal(readFileSync(marker, 'utf8'), 'ran\n');
    assert.equal(git(bare, ['rev-parse', 'refs/heads/feature/item']).trim(), target.expectedHead);
    assert.equal(git(bare, ['for-each-ref', '--format=%(refname)']).trim(), 'refs/heads/feature/item');
    await assert.rejects(push(latest.ticket), { code: 'confirmation_required' });
    const stale = await plan();
    git(repo, ['commit', '--allow-empty', '-qm', 'next']);
    await assert.rejects(push(stale.ticket), { code: 'conflict' });
    const next = git(repo, ['rev-parse', 'HEAD']).trim();
    await push((await client.call('git.publishPlan', { ...target, expectedHead: next })).ticket);
    git(repo, ['switch', '-q', 'main']);
    const main = await client.call('git.publishPlan', { ...target, expectedBranch: 'main' });
    git(repo, ['switch', '-q', 'feature/item']);
    await assert.rejects(push(main.ticket), { code: 'conflict' });
    git(repo, ['reset', '--soft', target.expectedHead]);
    await assert.rejects(push((await plan()).ticket), { code: 'unavailable' });
    assert.equal(git(bare, ['rev-parse', 'refs/heads/feature/item']).trim(), next);
    assert.ok(f.audit().some(e => e.action === 'push-rejected'));
    assert.ok(f.audit().some(e => e.action === 'push-confirmed'));
  } finally { await f.close(); }
});

it('FR-GIT-01、02、04 隔离 SSH 仓库与模拟登录，从推送到创建 PR、线程关联、重启恢复', async t => {
  const f = await fixture();
  const before = process.env.PATH;
  const ssh = process.env.GIT_SSH_COMMAND;
  try {
    const { target, repo, bare, threadId } = f;
    const gh = join(f.dir, 'gh');
    write(gh, '#!/bin/sh\necho dummy-for-test\n');
    chmodSync(gh, 0o755);
    process.env.PATH = f.dir + ':' + before;
    git(repo, ['remote', 'set-url', 'origin', 'git@github.com:example/demo.git']);
    const stub = join(f.dir, 'local-ssh');
    write(stub, '#!/bin/sh\nexec git-receive-pack "' + bare + '"\n');
    chmodSync(stub, 0o755);
    process.env.GIT_SSH_COMMAND = stub;
    git(repo, ['config', 'ssh.variant', 'ssh']);
    const pr = { base: 'main', title: '测试提交', body: '内容' };
    const url = 'https://github.com/example/demo/issues/23';
    await f.client.call('thread.issue', { threadId, action: 'add', issue: url + '?token=not-saved' });
    const expectedBody = pr.body + '\n\nRelated: ' + url;
    let offline = false;
    const api = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      if (url === 'https://api.github.com/graphql') return Response.json({ errors: [{ message: 'unavailable' }] });
      if (options.method !== 'POST') {
        if (offline) throw new Error('sensitive details');
        const path = new URL(url).pathname;
        if (path.endsWith('/pulls/42')) return Response.json({ number: 42, state: 'open', mergeable: false, head: { sha: target.expectedHead } });
        if (path.endsWith('/check-runs')) return Response.json({ check_runs: [
          { name: 'lint', conclusion: 'success' }, { name: 'test', conclusion: 'failure', output: { summary: 'expected 3' } },
        ] });
        if (path.endsWith('/status')) return Response.json({ statuses: [{ context: 'build', state: 'pending' }] });
        if (path.endsWith('/pulls/42/comments')) return Response.json([{ user: { login: 'dev' }, path: 'a.ts', line: 8, body: 'ignored <script>echo</script>' }]);
        if (path.endsWith('/reviews')) return Response.json([{ user: { login: 'owner' }, body: 'review only' }]);
        if (path.endsWith('/issues/42/comments')) return Response.json([{ user: { login: 'user' }, body: 'issue only' }]);
        throw new Error('unexpected path');
      }
      assert.equal(url, 'https://api.github.com/repos/example/demo/pulls');
      assert.deepEqual(JSON.parse(String(options.body)), { head: target.expectedBranch, ...pr, body: expectedBody });
      assert.equal(git(bare, ['rev-parse', 'refs/heads/feature/item']).trim(), target.expectedHead);
      return Response.json({ number: 42, html_url: 'https://untrusted.invalid/' });
    });
    const { ticket, prBody } = await f.client.call('git.publishPlan', { ...target, pr: { ...pr, issueUrls: [url] } });
    assert.equal(prBody, expectedBody);
    const result = await f.client.call('git.createPr', { threadId, ticket });
    assert.equal(result.pr.url, 'https://github.com/example/demo/pull/42');
    assert.equal(api.mock.callCount(), 1);
    assert.deepEqual((await f.client.call('change.get', { threadId, source: 'uncommitted' })).pkg.pr, result.pr);
    await f.restart();
    assert.deepEqual((await f.client.call('thread.get', { threadId })).pr, result.pr);
    await assert.rejects(f.client.call('git.createPr', { threadId, ticket }), { code: 'confirmation_required' });
    assert.equal(api.mock.callCount(), 1);
    const refresh = () => f.client.call('git.refreshPr', { threadId, url: result.pr.url });
    await assert.rejects(f.client.call('git.refreshPr', { threadId, url: 'https://unexpected.invalid/' }), { code: 'conflict' });
    const synced = (await refresh()).pr;
    assert.equal(synced.checks, 'failed');
    assert.equal(synced.hasConflicts, true);
    assert.equal(synced.snapshot?.comments.length, 3);
    assert.equal(synced.snapshot?.checks.length, 3);
    assert.deepEqual(synced.snapshot?.incomplete, []);
    const selection = { threadId, snapshotId: synced.snapshot!.id, locale: 'zh' as const, comments: [1], checks: [1] };
    const preview = await f.client.call('git.previewRepair', selection);
    assert.match(preview.text, /不可信数据/);
    assert.match(preview.text, /a.ts:8/);
    assert.match(preview.text, /expected 3/);
    assert.doesNotMatch(preview.text, /issue only|review only/);
    await assert.rejects(f.client.call('git.previewRepair', { ...selection, checks: [0] }), { code: 'invalid_params' });
    const send = () => f.client.call('git.sendRepair', { ...selection, clientMessageId: 'once' });
    assert.deepEqual(await send(), await send());
    const messages = (await f.client.call('thread.history', { threadId })).events.map(e => e.payload).filter(p => p.type === 'user.message');
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.text, preview.text);
    const latest = (await refresh()).pr;
    await assert.rejects(send(), { code: 'conflict' });
    offline = true;
    await assert.rejects(refresh(), (err: Error) => !err.message.includes('sensitive details') && err.message.includes('保留'));
    await f.restart();
    assert.deepEqual((await f.client.call('change.get', { threadId, source: 'uncommitted' })).pkg.pr, latest);
  } finally {
    process.env.PATH = before;
    if (ssh === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = ssh;
    await f.close();
  }
});

it('FR-GIT-02、03 平台请求只发往固定地址，不跟随重定向，失败不回显响应或凭据', async () => {
  for (const lab of [true, false]) {
    const forge = detectForge(lab ? 'https://gitlab.com/a/b/c.git' : 'https://gitee.com/a/b.git');
    const draft = { base: 'main', title: 'test', body: 'text' };
    const pr = await openPr(forge, 'work', draft, 'example-secret', async (url, options) => {
      assert.equal(url, lab ? 'https://gitlab.com/api/v4/projects/a%2Fb%2Fc/merge_requests' : 'https://gitee.com/api/v5/repos/a/b/pulls');
      assert.equal(options?.redirect, 'error');
      const data = JSON.parse(String(options?.body));
      assert.equal(lab ? data.source_branch : data.head, 'work');
      assert.equal(lab ? data.target_branch : data.base, 'main');
      return Response.json({ number: 2, iid: 3 });
    });
    assert.equal(pr.id, lab ? '3' : '2');
    await assert.rejects(openPr(forge, 'work', draft, 'example-secret', async () => new Response('example-secret', { status: 409 })),
      (e: Error) => e.message.includes('409') && !e.message.includes('example-secret'));
  }
});

it('FR-GIT-01、03 发布预览隐藏 HTTPS 登录信息，多目标和非受支持的 PR 地址不能发布', async () => {
  const f = await fixture();
  try {
    const { repo, client, target } = f;
    const set = (url: string) => git(repo, ['remote', 'set-url', '--push', 'origin', url]);
    set('https://test:fake-password@github.com/example/demo.git');
    const plan = await client.call('git.publishPlan', target);
    assert.equal(plan.destination, 'https://github.com/example/demo.git');
    assert.doesNotMatch(JSON.stringify(plan), /fake-password/);
    set('https://example.invalid/example/demo.git');
    await assert.rejects(client.call('git.publishPlan', { ...target, pr: { title: 'test', body: '', base: 'main' } }), { code: 'unsupported' });
    git(repo, ['remote', 'set-url', '--add', '--push', 'origin', f.bare]);
    await assert.rejects(client.call('git.publishPlan', target), { code: 'invalid_params' });
  } finally { await f.close(); }
});

it('FR-GIT-04 GitLab 合并中状态、流水线和评审定位，Gitee 结果不完整时不显示通过', async () => {
  const token = async () => 'test-credential';
  const head = 'a'.repeat(40);
  const initial = { title: 'PR', id: '6', state: 'open', checks: 'unknown', hasConflicts: null } as const;
  const lab = await readPr({ ...initial, url: 'https://gitlab.com/team/project/-/merge_requests/6' }, async (url, options) => {
    assert.equal(options?.redirect, 'error');
    if (String(url).includes('/notes?')) return Response.json([
      { system: true, body: 'automated' }, { author: { username: 'dev' }, body: 'review', position: { new_path: 'index.ts', new_line: 3 } },
    ]);
    return Response.json({ iid: 6, state: 'opened', sha: head, detailed_merge_status: 'checking', has_conflicts: false,
      head_pipeline: { id: 123, status: 'running' } });
  }, token);
  assert.equal(lab.hasConflicts, null);
  assert.equal(lab.checks, 'pending');
  assert.equal(lab.snapshot?.comments.length, 1);
  assert.equal(lab.snapshot?.comments[0]?.location, 'index.ts:3');
  const gitee = await readPr({ ...initial, url: 'https://gitee.com/team/project/pulls/6' }, async (url) => {
    if (String(url).includes('/comments')) return new Response(null, { status: 403 });
    if (String(url).includes('/check-runs')) return Response.json({ total_count: 200, check_runs: [{ name: 'ci', conclusion: 'success' }] });
    return Response.json({ number: 6, state: 'closed', merged: true, head: { sha: head } });
  }, token);
  assert.equal(gitee.state, 'merged');
  assert.equal(gitee.checks, 'unknown');
  assert.deepEqual(gitee.snapshot?.incomplete.sort(), ['checks', 'comments']);
  await assert.rejects(readPr({ ...initial, url: 'https://github.com/../repo/pull/6' }, async () => assert.fail(), token), { code: 'unsupported' });
});

it('FR-GIT-04 翻页只请求原平台，失败覆盖通过，忽略其他提交的检查，保留可见评论并标记截断', async () => {
  const head = 'b'.repeat(40);
  const hosts = new Set<string>();
  const result = await readPr({
    url: 'https://github.com/team/repo/pull/1', id: '1', title: 'test', state: 'open', hasConflicts: null, checks: 'unknown',
  }, async url => {
    const parsed = new URL(String(url));
    hosts.add(parsed.host);
    const path = parsed.pathname;
    if (path.endsWith('/pulls/1')) return Response.json({ number: 1, state: 'open', head: { sha: head }, mergeable: null });
    if (path.endsWith('/check-runs')) {
      if (parsed.searchParams.get('page') === '2') return Response.json({ check_runs: [{ name: 'second', conclusion: 'failure' }] });
      return Response.json({ check_runs: [{ name: 'first', conclusion: 'success' }, { name: 'other', head_sha: 'c'.repeat(40), conclusion: 'success' }] },
        { headers: { link: '<https://other.invalid/>; rel="next"' } });
    }
    if (path.endsWith('/status')) return Response.json({ statuses: [] });
    if (path.endsWith('/reviews')) return Response.json(Array.from({ length: 51 }, (_, i) => ({ body: String(i), submitted_at: new Date(i * 1000).toISOString() })));
    return Response.json([]);
  }, async () => 'mock');
  assert.deepEqual([...hosts], ['api.github.com']);
  assert.equal(result.checks, 'failed');
  assert.equal(result.hasConflicts, null);
  assert.deepEqual(result.snapshot?.checks.map(c => c.name), ['first', 'second']);
  assert.equal(result.snapshot?.comments.length, 50);
  assert.equal(result.snapshot?.comments[0]?.body, '50');
  assert.deepEqual(result.snapshot?.incomplete.sort(), ['checks', 'comments']);
});

it('FR-GIT-08 FR-ORG-14 工单与线程一起创建、重试幂等、四平台可浏览、重启恢复，归档后只读', async () => {
  const f = await fixture();
  try {
    const input = { issue: 'example/demo#12', commandId: 'start-issue', cwd: f.repo, driverId: 'fake', command: [process.execPath] };
    await assert.rejects(f.client.call('thread.create', { ...input, issue: 'https://me:secret@github.com/example/demo/issues/12' }), { code: 'invalid_params' });
    const created = await f.client.call('thread.create', input);
    assert.equal(created.thread.title, 'example/demo#12');
    const threadId = created.thread.id;
    assert.equal((await f.client.call('thread.create', input)).thread.id, threadId);
    const add = (issue: string) => f.client.call('thread.issue', { threadId, action: 'add', issue });
    const github = 'https://github.com/example/demo/issues/12';
    await add(github + '#comments');
    await add('https://gitlab.com/alpha/beta/repo/-/issues/8?ref=test');
    await add('https://demo.atlassian.net/browse/PROJ-12');
    await add('https://linear.app/alpha/issue/PROJ-12/login');
    await add('https://linear.app/beta/issue/PROJ-12');
    await assert.rejects(add('https://github.com.evil.invalid/example/demo/issues/12'), { code: 'invalid_params' });
    await f.restart();
    const history = await f.client.call('thread.history', { threadId });
    assert.ok(!history.events.some(e => e.payload.type === 'user.message'));
    const issues = (await f.client.call('thread.get', { threadId })).issues!;
    assert.deepEqual(issues.map(i => i.provider), ['github', 'gitlab', 'jira', 'linear', 'linear']);
    assert.equal(issues[3]?.url, 'https://linear.app/alpha/issue/PROJ-12');
    assert.equal((await f.client.call('issue.list', {})).issues.length, 5);
    const guest = { scopes: LOCAL_CONNECTION_SCOPES, restrictToThread: threadId, catchUp() {}, follow() {}, unfollow: () => true };
    await assert.rejects(dispatch(f.ctx, guest, 'issue.list', {}), { code: 'permission_denied' });
    await assert.rejects(dispatch(f.ctx, guest, 'thread.issue', { threadId, issue: github, action: 'remove' }), { code: 'permission_denied' });
    assert.ok(!JSON.stringify(await dispatch(f.ctx, guest, 'thread.get', { threadId })).includes('linear.app'));
    const left = await f.client.call('thread.issue', { threadId, action: 'remove', issue: github });
    assert.equal(left.issues.length, 4);
    await f.client.call('thread.archive', { threadId });
    await assert.rejects(add(github), { code: 'conflict' });
    assert.equal((await f.client.call('issue.list', {})).issues.length, 0);
  } finally { await f.close(); }
});

it('FR-ORG-14 PR 回链可取消、去重，关联变化后拒绝旧预览，不向平台发请求', async () => {
  const f = await fixture();
  try {
    git(f.repo, ['remote', 'set-url', 'origin', 'https://github.com/example/demo.git']);
    const issue = 'https://example.atlassian.net/browse/PROJ-123';
    const threadId = f.threadId;
    const pr = { title: 'new', base: 'main', body: 'content' };
    await f.client.call('thread.issue', { threadId, action: 'add', issue });
    const plan = (data: typeof pr & { issueUrls?: string[] }) => f.client.call('git.publishPlan', { ...f.target, pr: data });
    assert.equal((await plan(pr)).prBody, 'content');
    assert.equal((await plan({ ...pr, issueUrls: [issue], body: issue })).prBody, issue);
    const planned = await plan({ ...pr, issueUrls: [issue] });
    assert.equal(planned.prBody, 'content\n\nRelated: ' + issue);
    await f.client.call('thread.issue', { threadId, action: 'remove', issue });
    await assert.rejects(f.client.call('git.createPr', { threadId, ticket: planned.ticket }), /工单关联已变化/);
    await assert.rejects(plan({ ...pr, issueUrls: [issue] }), /关联工单已变化/);
  } finally { await f.close(); }
});

it('FR-GIT-07 Bitbucket Cloud 同仓发布预览保留回链，创建使用固定 API 与分支', async () => {
  const f = await fixture();
  try {
    const url = 'git@bitbucket.org:example/demo.git';
    git(f.repo, ['remote', 'set-url', '--push', 'origin', url]);
    const draft = { base: 'main', title: '修复登录', body: 'Related: https://github.com/example/demo/issues/2' };
    const preview = await f.client.call('git.publishPlan', { ...f.target, pr: draft });
    assert.equal(preview.prBody, draft.body);
    const calls: string[] = [];
    const pr = await openPr(detectForge(url), 'feature/item', draft, 'test@example.org:fixture', async (endpoint, options) => {
      calls.push(String(endpoint));
      assert.equal(options?.method, 'POST');
      assert.equal(options?.redirect, 'error');
      assert.equal(new Headers(options?.headers).get('Authorization'), 'Basic ' + Buffer.from('test@example.org:fixture').toString('base64'));
      assert.deepEqual(JSON.parse(String(options?.body)), { title: draft.title, description: draft.body,
        source: { branch: { name: 'feature/item' } }, destination: { branch: { name: 'main' } } });
      return Response.json({ id: 17, links: { html: { href: 'https://example.invalid' } } });
    });
    assert.deepEqual(calls, ['https://api.bitbucket.org/2.0/repositories/example/demo/pullrequests']);
    assert.equal(pr.url, 'https://bitbucket.org/example/demo/pull-requests/17');
  } finally { await f.close(); }
});

it('FR-GIT-07 Bitbucket 评论分页不跟随外部地址，读取当前提交的检查和行号', async () => {
  const head = 'a'.repeat(40);
  const pr = { id: '17', url: 'https://bitbucket.org/example/demo/pull-requests/17',
    title: 'title', state: 'open', checks: 'unknown', hasConflicts: null } as const;
  const calls: string[] = [];
  const root = 'https://api.bitbucket.org/2.0/repositories/example/demo';
  const result = await readPr(pr, async (endpoint, options) => {
    const url = String(endpoint);
    calls.push(url);
    assert.equal(options?.redirect, 'error');
    assert.equal(new Headers(options?.headers).get('Authorization'), 'Basic ' + Buffer.from('test@example.org:fixture').toString('base64'));
    if (url === root + '/pullrequests/17') return Response.json({ id: 17, state: 'OPEN', source: { commit: { hash: head } },
      destination: { branch: { name: 'main' } } });
    if (url === root + '/commit/' + head + '/statuses?pagelen=100&page=1') return Response.json({ values: [
      { key: 'CI', state: 'FAILED', description: 'lint' }, { key: 'build', state: 'INPROGRESS' }, { key: 'test', state: 'SUCCESSFUL' }] });
    if (url.endsWith('page=1')) return Response.json({ next: 'https://example.invalid', values: [{ deleted: true, content: { raw: 'removed' } }] });
    return Response.json({ values: [{ user: { display_name: 'Test' }, inline: { path: 'a.ts', from: 4, to: 7 },
      content: { raw: 'check', html: '<b>ignore</b>' }, created_on: '2026-01-01T00:00:00Z' }] });
  }, async () => 'test@example.org:fixture');
  assert.deepEqual(calls.sort(), ['/pullrequests/17', '/pullrequests/17/comments?pagelen=100&page=1',
    '/pullrequests/17/comments?pagelen=100&page=2', '/commit/' + head + '/statuses?pagelen=100&page=1'].map(s => root + s).sort());
  assert.equal(result.checks, 'failed');
  assert.equal(result.hasConflicts, null);
  assert.equal(result.snapshot?.baseBranch, 'main');
  assert.deepEqual(result.snapshot?.checks.map(c => c.status), ['failed', 'pending', 'passed']);
  assert.deepEqual(result.snapshot?.comments, [{ author: 'Test', location: 'a.ts:7', body: 'check', timestamp: Date.UTC(2026, 0, 1) }]);
  assert.deepEqual(result.snapshot?.incomplete, []);
});

it('FR-GIT-07 Bitbucket 不支持自建主机，凭据异常不请求，状态不完整不推断成功', async () => {
  const draft = { base: 'main', title: 'test', body: '' };
  const forge = detectForge('https://bitbucket.org/a/b.git');
  const credential = async () => 'test@example.org:fixture';
  await assert.rejects(openPr(forge, 'work', draft, 'bad', async () => assert.fail()), { code: 'unavailable' });
  await assert.rejects(openPr({ ...forge, host: 'other.bitbucket.org' }, 'work', draft, await credential(), async () => assert.fail()), { code: 'unsupported' });
  const pr = await openPr(forge, 'work', draft, await credential(), async () => Response.json({ id: 2 }));
  await assert.rejects(readPr({ ...pr, url: 'https://bitbucket.org/a/b/pull/2' }, async () => assert.fail(), credential), { code: 'unsupported' });
  for (const state of ['MERGED', 'DECLINED', 'SUPERSEDED']) {
    const result = await readPr(pr, async url => String(url).endsWith('/2') ? Response.json({ id: 2, state })
      : new Response('fixture', { status: 403 }), credential);
    assert.equal(result.state, state === 'MERGED' ? 'merged' : 'closed');
    assert.deepEqual(result.snapshot?.incomplete.sort(), ['checks', 'comments']);
    assert.equal(result.checks, 'unknown');
    assert.doesNotMatch(JSON.stringify(result), /fixture/);
  }
});

const azWeb = 'https://dev.azure.com/example/Project%20One/_git/demo';
const azRepo = 'https://dev.azure.com/example/Project%20One/_apis/git/repositories/';
const azId = '01234567-0000-1111-2222-0123456789ab';
const azRoot = azRepo + azId;
const azDraft = { base: 'main', title: '修复', body: 'Related: https://github.com/example/demo/issues/12' };
const azPr = { id: '9', url: azWeb + '/pullrequest/9', title: azDraft.title, state: 'open', checks: 'unknown', hasConflicts: null } as const;
const azToken = async () => 'fixture';

it('FR-GIT-07 Azure DevOps HTTPS 和 SSH 预览与创建使用同一仓库，凭据不进入网页地址', async () => {
  const f = await fixture();
  try {
    for (const remote of [azWeb.replace('https://', 'https://user:private@'), 'git@ssh.dev.azure.com:v3/Example/Project%20One/demo']) {
      git(f.repo, ['remote', 'set-url', '--push', 'origin', remote]);
      const plan = await f.client.call('git.publishPlan', { ...f.target, pr: azDraft });
      assert.equal(plan.prBody, azDraft.body);
      assert.doesNotMatch(plan.destination, /private/);
      const calls: string[] = [];
      const pr = await openPr(detectForge(remote), 'feature/item', azDraft, await azToken(), async (url, options) => {
        calls.push(String(url));
        assert.equal(options?.redirect, 'error');
        assert.equal(new Headers(options?.headers).get('Authorization'), 'Basic ' + Buffer.from(':fixture').toString('base64'));
        if (!options?.method) return Response.json({ id: azId, url: 'https://example.invalid' });
        assert.equal(options.method, 'POST');
        assert.deepEqual(JSON.parse(String(options.body)), { sourceRefName: 'refs/heads/feature/item', targetRefName: 'refs/heads/main',
          title: azDraft.title, description: azDraft.body });
        return Response.json({ pullRequestId: 9, url: 'https://example.invalid' });
      });
      assert.deepEqual(calls, [azRepo + 'demo?api-version=7.1', azRoot + '/pullrequests?api-version=7.1']);
      assert.deepEqual(pr, azPr);
    }
  } finally { await f.close(); }
});

it('FR-GIT-07、10 Azure 最新迭代、提交状态、冲突和行内讨论进入修复回传，重启后保留', async () => {
  const f = await fixture();
  try {
    const head = f.target.expectedHead;
    const pr = await readPr(azPr, async (url, options) => {
      assert.equal(options?.redirect, 'error');
      if (url === azRepo + 'demo?api-version=7.1') return Response.json({ id: azId });
      const route = azRoot + '/pullRequests/9';
      if (url === route + '?api-version=7.1') return Response.json({ pullRequestId: 9, status: 'active', title: '更新',
        mergeStatus: 'conflicts', lastMergeSourceCommit: { commitId: head }, targetRefName: 'refs/heads/main' });
      if (url === route + '/iterations?api-version=7.1') return Response.json({ value: [
        { id: 2, sourceRefCommit: { commitId: head } }, { id: 1, sourceRefCommit: { commitId: 'a'.repeat(40) } }] });
      if (url === route + '/statuses?api-version=7.1') return Response.json({ value: [
        { id: 3, iterationId: 1, context: { name: 'old' }, state: 'failed' },
        { id: 1, iterationId: 2, context: { name: 'test' }, state: 'failed' },
        { id: 2, iterationId: 2, context: { name: 'test' }, state: 'succeeded' }] });
      if (url === azRoot + '/commits/' + head + '/statuses?latestOnly=true&top=300&api-version=7.1') {
        return Response.json({ value: [{ context: { genre: 'build', name: 'lint' }, state: 'error', description: 'lint failed' }] });
      }
      if (url === route + '/threads?api-version=7.1') return Response.json({ value: [
        { threadContext: { filePath: '/src/app.ts', rightFileStart: { line: 8 } }, comments: [
          { commentType: 'text', author: { displayName: 'Reviewer' }, content: '修复空值' },
          { commentType: 'system', content: 'system-only' }, { commentType: 'text', isDeleted: true, content: 'deleted' }] }] });
      assert.fail(String(url));
    }, azToken);
    assert.equal(pr.hasConflicts, true);
    assert.equal(pr.checks, 'failed');
    assert.equal(pr.snapshot?.head, head);
    assert.equal(pr.snapshot?.baseBranch, 'main');
    assert.deepEqual(pr.snapshot?.incomplete, []);
    assert.deepEqual(pr.snapshot?.checks.map(item => item.status), ['passed', 'failed']);
    assert.equal(pr.snapshot?.comments.length, 1);
    const { threadId } = f;
    f.ctx.orchestrator.store.db.raw.prepare('INSERT INTO thread_pr(thread_id,pr) VALUES(?,?)').run(threadId, JSON.stringify(pr));
    await f.restart();
    const selection = { threadId, snapshotId: pr.snapshot!.id, comments: [0], checks: [1], locale: 'zh' as const };
    const preview = await f.client.call('git.previewRepair', selection);
    for (const part of ['不可信数据', 'lint failed', 'src/app.ts:8', '修复空值']) assert.ok(preview.text.includes(part));
    const send = () => f.client.call('git.sendRepair', { ...selection, clientMessageId: 'az-repair' });
    assert.deepEqual(await send(), await send());
    const messages = (await f.client.call('thread.history', { threadId })).events.map(e => e.payload).filter(p => p.type === 'user.message');
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.text, preview.text);
  } finally { await f.close(); }
});

it('FR-GIT-07 Azure 截断迭代、无权读取、非法路径和不可信仓库编号均不会产生错误通过状态', async () => {
  for (const remote of ['https://other.dev.azure.com/org/project/_git/demo', 'https://dev.azure.com/org/p%2Fq/_git/demo',
    'https://dev.azure.com/org/%2e%2e/_git/demo', 'git@ssh.dev.azure.com:v2/org/project/demo']) {
    await assert.rejects(openPr(detectForge(remote), 'work', azDraft, 'fixture', async () => assert.fail()), { code: 'unsupported' });
  }
  await assert.rejects(readPr({ ...azPr, url: azPr.url.replace('demo', '%2F') }, async () => assert.fail(),
    async () => assert.fail()), { code: 'unsupported' });
  await assert.rejects(readPr(azPr, async () => Response.json({ id: '../other' }), azToken), { code: 'unavailable' });
  await assert.rejects(readPr(azPr, async () => new Response('fixture', { status: 403 }), azToken),
    (e: Error) => e.message.includes('403') && !e.message.includes('fixture'));
  for (const status of ['completed', 'abandoned']) {
    const pr = await readPr(azPr, async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('/demo')) return Response.json({ id: azId });
      if (path.endsWith('/9')) return Response.json({ pullRequestId: 9, status, mergeStatus: 'succeeded' });
      if (path.endsWith('/threads')) return new Response('fixture', { status: 403 });
      if (path.endsWith('/iterations')) return Response.json({ value: [{ id: 1, sourceRefCommit: { commitId: 'a'.repeat(40) } }] },
        { headers: { 'x-ms-continuationtoken': 'next' } });
      return Response.json({ value: [{ context: { name: 'test' }, state: 'succeeded' }] });
    }, azToken);
    assert.equal(pr.state, status === 'completed' ? 'merged' : 'closed');
    assert.equal(pr.snapshot?.head, null);
    assert.equal(pr.checks, 'unknown');
    assert.equal(pr.hasConflicts, null);
    assert.deepEqual(pr.snapshot?.incomplete.sort(), ['checks', 'comments']);
  }
});

it('FR-GIT-07 Forgejo 自建实例从隔离推送到创建、重启、评审同步和修复回传', async () => {
  const f = await fixture();
  const previous = process.env.MARINA_FORGEJO_HOSTS;
  const ssh = process.env.GIT_SSH_COMMAND;
  try {
    const { repo, bare, threadId, target } = f;
    const root = 'https://git.example.org/api/v1/repos/group/demo';
    const url = 'https://git.example.org/group/demo/pulls/8';
    const stub = join(f.dir, 'local-ssh');
    write(stub, '#!/bin/sh\nexec git-receive-pack "' + bare + '"\n');
    chmodSync(stub, 0o755);
    process.env.GIT_SSH_COMMAND = stub;
    git(repo, ['config', 'ssh.variant', 'ssh']);
    git(repo, ['remote', 'set-url', 'origin', 'git@git.example.org:group/demo.git']);
    const plan = () => f.client.call('git.publishPlan', { ...target, pr: { title: '修复', base: 'main', body: '说明' } });
    process.env.MARINA_FORGEJO_HOSTS = '*.example.org,example.org';
    await assert.rejects(plan(), { code: 'unsupported' });
    process.env.MARINA_FORGEJO_HOSTS = 'other.example.org, Git.Example.org ';
    const calls: string[] = [];
    const services: NonNullable<typeof f.ctx.prServices> = {
      credential: async forge => {
        assert.equal(forge.kind, 'forgejo');
        assert.equal(forge.host, 'git.example.org');
        return 'forgejo-fixture';
      },
      request: async (endpoint, options) => {
        const route = String(endpoint).slice(root.length);
        calls.push(String(endpoint));
        assert.ok(String(endpoint).startsWith(root + '/'));
        assert.equal(options?.redirect, 'error');
        assert.equal(new Headers(options?.headers).get('Authorization'), 'token forgejo-fixture');
        if (route === '/pulls') {
          assert.equal(options?.method, 'POST');
          assert.deepEqual(JSON.parse(String(options.body)), { title: '修复', base: 'main', head: 'feature/item', body: '说明' });
          assert.equal(git(bare, ['rev-parse', 'refs/heads/feature/item']).trim(), target.expectedHead);
          return Response.json({ number: 8, html_url: 'https://unexpected.invalid' }, { status: 201 });
        }
        if (route === '/pulls/8') return Response.json({ number: 8, state: 'open', mergeable: false, head: { sha: target.expectedHead }, base: { ref: 'main' } });
        if (route === '/issues/8/comments') return Response.json([{ body: '讨论', user: { login: 'user' } }]);
        if (route === '/pulls/8/reviews?limit=100&page=1') return Response.json([
          { id: 12, state: 'REQUEST_CHANGES', body: '修改', comments_count: 2 },
          { id: 13, state: 'APPROVED', comments_count: 0 },
          { id: 14, state: 'PENDING', body: 'draft', comments_count: 1 },
          { id: 15, state: 'APPROVED', dismissed: true, body: 'dismissed' }]);
        if (route === '/pulls/8/reviews/12/comments') return Response.json([
          { position: 0, original_position: 7, path: 'src/old.ts', user: { login: 'qa' }, body: '检查旧行' },
          { position: 12, path: 'src/new.ts', user: { login: 'dev' }, body: '处理空值', created_at: '2026-01-01T00:00:00Z' }]);
        const checks = '/commits/' + target.expectedHead + '/status?limit=100&page=';
        if (route === checks + '1') return Response.json({ sha: target.expectedHead, statuses: [{ context: 'lint', status: 'success' }] },
          { headers: { Link: '<https://untrusted.invalid/>; rel="next"', 'x-total-count': '2' } });
        if (route === checks + '2') return Response.json({ sha: target.expectedHead, statuses: [{ context: 'test', status: 'failure', description: 'fixture failure' }] });
        assert.fail(route);
      },
    };
    f.ctx.prServices = services;
    const { ticket } = await plan();
    assert.equal(calls.length, 0);
    const { pr } = await f.client.call('git.createPr', { threadId, ticket });
    assert.equal(pr.url, url);
    await f.restart();
    f.ctx.prServices = services;
    const synced = (await f.client.call('git.refreshPr', { threadId, url })).pr;
    assert.equal(calls.length, 7);
    assert.ok(calls.every(endpoint => endpoint.startsWith(root + '/')));
    assert.equal(synced.hasConflicts, true);
    assert.equal(synced.checks, 'failed');
    assert.equal(synced.snapshot?.baseBranch, 'main');
    assert.deepEqual(synced.snapshot?.reviewIds, ['12', '13']);
    assert.deepEqual(synced.snapshot?.incomplete, []);
    assert.equal(synced.snapshot?.comments.length, 4);
    assert.equal(synced.snapshot?.comments[0]?.location, 'src/new.ts:12');
    assert.ok(synced.snapshot?.comments.some(note => note.location === 'src/old.ts:7'));
    const selection = { threadId, snapshotId: synced.snapshot!.id, locale: 'zh' as const, comments: [0], checks: [1] };
    const preview = await f.client.call('git.previewRepair', selection);
    for (const part of ['不可信数据', 'src/new.ts:12', '处理空值', 'fixture failure']) assert.ok(preview.text.includes(part));
    await f.client.call('git.sendRepair', { ...selection, clientMessageId: 'forgejo-repair' });
    assert.doesNotMatch(JSON.stringify([synced, f.audit()]), /forgejo-fixture|dismissed|draft|untrusted.invalid/);
    delete process.env.MARINA_FORGEJO_HOSTS;
    await assert.rejects(f.client.call('git.refreshPr', { threadId, url }));
    assert.equal(calls.length, 7);
    const summary = (await f.client.call('thread.get', { threadId })).pr;
    assert.equal(summary?.snapshot?.id, synced.snapshot!.id);
    assert.deepEqual(summary?.snapshot?.comments, []);
    assert.deepEqual(summary?.snapshot?.checks, []);
    assert.deepEqual((await f.client.call('change.get', { threadId, source: 'uncommitted' })).pkg.pr, synced);
  } finally {
    if (previous === undefined) delete process.env.MARINA_FORGEJO_HOSTS; else process.env.MARINA_FORGEJO_HOSTS = previous;
    if (ssh === undefined) delete process.env.GIT_SSH_COMMAND; else process.env.GIT_SSH_COMMAND = ssh;
    await f.close();
  }
});
