import assert from 'node:assert/strict';
import { it } from 'node:test';
import { join } from 'node:path';
import { LOCAL_CONNECTION_SCOPES, type PullRequest } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { dispatch } from '../src/rpc.ts';
import { listAudit } from '../src/permissions/audit.ts';
import { git, makeRepo, scratch, write } from '../src/workspace/test-helpers.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';

async function fixture(lab = false) {
  const temp = scratch('merge');
  const cwd = makeRepo(temp.dir);
  git(cwd, ['switch', '-qc', 'topic']);
  const command = [process.execPath, '-e', 'console.log("ok")'];
  write(join(cwd, 'marina.json'), JSON.stringify({ verify: command }));
  git(cwd, ['add', 'marina.json']);
  git(cwd, ['commit', '-qm', 'add verification']);
  const head = git(cwd, ['rev-parse', 'HEAD']).trim();
  const app = createApp({ dataDir: temp.dir, adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [] });
  const { ctx } = app;
  const { url } = await app.listen(0);
  const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  const threadId = (await client.call('thread.create', { driverId: 'fake', command: [process.execPath], cwd })).thread.id;
  const pr: PullRequest = { id: '7', title: 'test', checks: 'none', hasConflicts: false, state: 'open',
    url: lab ? 'https://gitlab.com/example/app/-/merge_requests/7' : 'https://github.com/example/app/pull/7',
    snapshot: { id: 'sync', head, baseBranch: 'main', at: Date.now(), checks: [], comments: [], incomplete: [] } };
  const db = app.orchestrator.store.db;
  db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(threadId, JSON.stringify(pr));
  const params = { threadId, snapshotId: 'sync', expectedHead: head };
  const writes: { url: string; options?: RequestInit }[] = [];
  const prompts: string[] = [];
  const controls = { confirmed: false, head, base: 'main', status: 200, calls: 0, mutate: false, suffix: '', missingHead: false, pages: false };
  ctx.mergeServices = {
    confirm: async message => { prompts.push(message); return controls.confirmed; },
    credential: async () => 'fake-test-only',
    request: async (url, options = {}) => {
      controls.calls++;
      if (options.method === 'PUT') {
        writes.push({ url: String(url), options });
        return Response.json(lab ? { iid: 7, state: 'merged' } : { merged: true }, { status: controls.status });
      }
      if (String(url).includes('/commits?')) {
        const messages = [
          ['2'.repeat(40), 'First\n\nCo-authored-by: Ada <ada@example.com>\nCo-authored-by: Bot <noreply@anthropic.com>'],
          [controls.missingHead ? '3'.repeat(40) : head, 'Second' + controls.suffix + '\n\nCo-authored-by: Ada <ada@example.com>\nSigned-off-by: Lin <lin@example.com>'],
        ];
        const items = lab ? messages.reverse().map(([id, message]) => ({ id, message }))
          : messages.map(([sha, message]) => ({ sha, commit: { message } }));
        if (!controls.pages) return Response.json(items);
        if (!String(url).startsWith('https://' + (lab ? 'gitlab.com/api/v4/' : 'api.github.com/repos/'))) throw new Error('unexpected host');
        return String(url).endsWith('&page=1') ? Response.json(items.slice(0, 1),
          { headers: lab ? { 'x-next-page': '2' } : { link: '<https://invalid.example/>; rel="next"' } })
          : Response.json(items.slice(1));
      }
      if (controls.mutate) write(join(cwd, 'README.md'), 'edited during sync\n');
      if (String(url).endsWith('/7')) return Response.json(lab
        ? { iid: 7, state: 'opened', has_conflicts: false, detailed_merge_status: 'mergeable', sha: controls.head,
          target_branch: controls.base, head_pipeline: null }
        : { number: 7, state: 'open', head: { sha: controls.head }, base: { ref: controls.base }, mergeable: true });
      return Response.json([]);
    },
  };
  return { ctx, controls, writes, prompts, params, head, cwd, client, threadId, pr,
    audit: () => listAudit(db, threadId).map(e => e.action),
    merge: () => client.call('git.mergePr', params),
    verify: async () => {
      await client.call('change.verify', { threadId, action: 'approveAndRun', command });
      await waitFor(() => app.orchestrator.getThread(threadId)?.statusReason === 'verify:passed', '等待验证', 15000);
    },
    async close() { client.dispose(); await app.close(); temp.cleanup(); } };
}

it('FR-REV-08 FR-REV-13 远程、缺失证据、过期快照、人工取消和验证后工作区变化不执行合并', async () => {
  const f = await fixture();
  try {
    await assert.rejects(dispatch(f.ctx, { scopes: LOCAL_CONNECTION_SCOPES, sessionId: 'remote',
      catchUp() {}, follow() {}, unfollow: () => true }, 'git.mergePr', f.params), { code: 'permission_denied' });
    await assert.rejects(f.merge(), /验证证据/);
    await f.verify();
    await assert.rejects(f.client.call('git.mergePr', { ...f.params, snapshotId: 'old' }), /同步 PR/);
    assert.equal(f.prompts.length, 0);
    await assert.rejects(f.merge(), /取消/);
    assert.equal(f.controls.calls, 0);
    assert.ok(f.audit().includes('merge-rejected'));
    f.controls.confirmed = true;
    f.controls.mutate = true;
    await assert.rejects(f.merge(), /工作区/);
    assert.equal(f.writes.length, 0);
    assert.equal((await f.client.call('change.get', { threadId: f.threadId, source: 'uncommitted' })).pkg.evidence.status, 'expired');
  } finally { await f.close(); }
});

for (const lab of [false, true]) it('FR-GIT-06 ' + (lab ? 'GitLab' : 'GitHub') + ' 复核目标和提交，平台拒绝不标已合并，成功后不重复提交', async () => {
  const f = await fixture(lab);
  try {
    await f.verify();
    f.controls.confirmed = true;
    f.controls.head = '1'.repeat(40);
    await assert.rejects(f.merge(), /移动/);
    f.controls.head = f.head;
    f.controls.base = 'other';
    await assert.rejects(f.merge(), /目标分支/);
    assert.equal(f.writes.length, 0);
    f.controls.base = 'main';
    f.controls.status = 409;
    await assert.rejects(f.merge(), /平台拒绝/);
    assert.ok(!f.audit().includes('merge-completed'));
    f.controls.status = 200;
    const result = await f.merge();
    assert.equal(result.pr.state, 'merged');
    assert.ok(f.prompts.every(message => message.includes(f.head) && message.includes('main') && message.includes(result.pr.url)));
    assert.equal(f.writes[1]?.url, lab ? 'https://gitlab.com/api/v4/projects/example%2Fapp/merge_requests/7/merge'
      : 'https://api.github.com/repos/example/app/pulls/7/merge');
    assert.equal(f.writes[1]?.options?.redirect, 'error');
    assert.deepEqual(JSON.parse(String(f.writes[1]?.options?.body)), { sha: f.head });
    assert.ok(f.audit().includes('merge-completed'));
    await assert.rejects(f.merge(), /同步 PR/);
    assert.equal(f.writes.length, 2);
  } finally { await f.close(); }
});

for (const lab of [false, true]) it('FR-GIT-09 ' + (lab ? 'GitLab' : 'GitHub') + ' 压缩合并复核说明，保留人类尾注并拒绝过期或重复票据', async () => {
  const f = await fixture(lab);
  const preview = () => f.client.call('git.previewSquash', f.params);
  const merge = (squashTicket: string) => f.client.call('git.mergePr', { ...f.params, squashTicket });
  try {
    await assert.rejects(dispatch(f.ctx, { scopes: LOCAL_CONNECTION_SCOPES, sessionId: 'remote',
      catchUp() {}, follow() {}, unfollow: () => true }, 'git.previewSquash', f.params), { code: 'permission_denied' });
    assert.equal(f.controls.calls, 0);
    await f.verify();
    f.controls.confirmed = true;
    f.controls.missingHead = true;
    await assert.rejects(preview(), /分支头/);
    f.controls.missingHead = false;
    f.controls.pages = true;
    const first = await preview();
    assert.equal(first.commits, 2);
    assert.deepEqual(first.removed, ['Co-authored-by: Bot <noreply@anthropic.com>']);
    assert.equal(first.text, 'test (#7)\n\n* First\n\n* Second\n\nCo-authored-by: Ada <ada@example.com>\nSigned-off-by: Lin <lin@example.com>');
    assert.equal(f.prompts.length, 0);
    f.controls.suffix = ' edited';
    await assert.rejects(merge(first.ticket), /说明已变化/);
    await assert.rejects(merge(first.ticket), /重新预览/);
    assert.equal(f.writes.length, 0);
    const next = await preview();
    assert.notEqual(next.previewId, first.previewId);
    const result = await merge(next.ticket);
    assert.ok(f.prompts.at(-1)?.includes(next.previewId));
    assert.equal(result.pr.state, 'merged');
    assert.equal(f.writes.length, 1);
    const payload = JSON.parse(String(f.writes[0]?.options?.body));
    assert.deepEqual(payload, lab ? { sha: f.head, squash: true, squash_commit_message: next.text }
      : { sha: f.head, merge_method: 'squash', commit_title: 'test (#7)', commit_message: next.text.split('\n').slice(2).join('\n') });
  } finally { await f.close(); }
});

async function automaticFixture(lab = false) {
  const f = await fixture(lab);
  const { ctx, controls, params, threadId, client, pr } = f;
  const api = ctx.mergeServices!;
  const original = api.request;
  const gate = { ci: 'pending', ready: false, reject: false, duplicate: false, incomplete: false, offline: false };
  api.request = async (url, options) => {
    if (gate.offline) throw new Error('private response');
    if (String(url).endsWith('/graphql')) {
      return Response.json({ data: { repository: { pullRequest: {
        state: 'OPEN', headRefOid: controls.head, baseRefName: controls.base, isDraft: false, isInMergeQueue: false,
        mergeStateStatus: gate.ready ? 'CLEAN' : 'BLOCKED', reviewDecision: gate.reject ? 'CHANGES_REQUESTED' : null,
        autoMergeRequest: gate.duplicate ? { enabledAt: 'today' } : null,
        statusCheckRollup: { contexts: { pageInfo: { hasNextPage: gate.incomplete },
          nodes: [{ isRequired: true, conclusion: gate.ci.toUpperCase() }] } },
      } } } });
    }
    if (String(url).includes('/check-runs')) return Response.json({ check_runs: [{ name: 'test', head_sha: controls.head, conclusion: gate.ci }] });
    if (lab && String(url).endsWith('/7')) return Response.json({ iid: 7, state: 'opened', draft: false, has_conflicts: false,
      detailed_merge_status: gate.reject ? 'requested_changes' : gate.ready ? 'mergeable' : 'ci_still_running',
      sha: controls.head, target_branch: controls.base, merge_when_pipeline_succeeds: gate.duplicate,
      head_pipeline: { id: 1, status: gate.ci, sha: gate.incomplete ? 'a'.repeat(40) : controls.head } });
    return original(url, options);
  };
  ctx.prServices = api;
  pr.checks = 'pending';
  pr.snapshot!.checks.push({ name: 'test', status: 'pending', summary: '' });
  ctx.orchestrator.store.db.raw.prepare('UPDATE thread_pr SET pr=? WHERE thread_id=?').run(JSON.stringify(pr), threadId);
  const start = { ...params, action: 'start' as const, hours: 4 as const };
  return { ...f, gate, start,
    arm: (squashTicket?: string) => client.call('git.autoMerge', { ...start, ...(squashTicket ? { squashTicket } : {}) }),
    cancel: (jobId: string) => client.call('git.autoMerge', { threadId, action: 'cancel', jobId }),
    status: () => client.call('git.autoMerge', { threadId, action: 'status' }),
    tick: async (now?: number) => {
      await ctx.autoMerge.tick(now);
      const result = ctx.autoMerge.status(threadId);
      assert.notEqual(result.state, 'off');
      if (result.state !== 'off') return result;
      throw new Error();
    },
  };
}

for (const lab of [false, true]) it('FR-GIT-07 ' + (lab ? 'GitLab' : 'GitHub') + ' 本机授权一次，CI 和平台策略通过后只提交一次，保留确认的压缩说明', async () => {
  const f = await automaticFixture(lab);
  try {
    f.controls.confirmed = true;
    await f.verify();
    const preview = await f.client.call('git.previewSquash', f.params);
    const status = await f.arm(preview.ticket);
    assert.equal(status.state, 'waiting');
    assert.equal(status.head, f.head);
    assert.equal(status.squash, true);
    assert.ok(f.prompts[0]!.includes(preview.previewId));
    assert.ok(f.prompts[0]!.includes('自动合并') && f.prompts[0]!.includes('4 小时') && f.prompts[0]!.includes(f.head));
    await assert.rejects(f.arm(), /自动合并任务/);
    await assert.rejects(f.merge(), /自动合并任务/);
    assert.equal((await f.tick()).waitingOn, 'checks');
    f.gate.ci = 'success';
    assert.equal((await f.tick()).waitingOn, 'platform');
    assert.equal(f.writes.length, 0);
    f.gate.ready = true;
    await Promise.all([f.tick(), f.tick()]);
    await f.tick();
    assert.equal((await f.status()).state, 'merged');
    assert.equal(f.writes.length, 1);
    assert.equal(f.prompts.length, 1);
    const payload = JSON.parse(String(f.writes[0]!.options!.body));
    assert.equal(payload.sha, f.head);
    assert.equal(lab ? payload.squash_commit_message : payload.commit_title + '\n\n' + payload.commit_message, preview.text);
    assert.equal((await f.client.call('thread.get', { threadId: f.threadId })).pr?.state, 'merged');
    assert.ok(f.audit().includes('auto-merge-started') && f.audit().includes('merge-completed'));
  } finally { await f.close(); }
});

it('FR-INB-10、FR-GIT-07 · 后台任务迟到会立即撤下等待中的自动合并，禁止复用旧验证', async () => {
  const f = await automaticFixture(false);
  try {
    f.controls.confirmed = true;
    await f.verify();
    assert.equal((await f.arm()).state, 'waiting');
    f.ctx.orchestrator.recordProviderEvent(f.threadId, { type: 'background.started', taskId: 'later', name: '后台执行' });
    const stopped = await f.status();
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.reason, 'changed');
    f.gate.ready = true;
    f.gate.ci = 'success';
    await f.tick();
    await assert.rejects(f.arm(), { code: 'conflict' });
    f.ctx.orchestrator.recordProviderEvent(f.threadId, { type: 'background.ended', taskId: 'later' });
    assert.equal((await f.status()).state, 'stopped');
    assert.equal(f.prompts.length, 1);
    assert.equal(f.writes.length, 0);
  } finally { await f.close(); }
});

it('FR-PRM-10 自动合并拒绝远程与访客、过期快照、非法期限、未验证或取消系统确认的请求', async () => {
  const f = await automaticFixture();
  try {
    for (const extra of [{ sessionId: 'remote' }, { restrictToThread: f.threadId }]) {
      const conn = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true, ...extra };
      await assert.rejects(dispatch(f.ctx, conn, 'git.autoMerge', f.start), { code: 'permission_denied' });
      await assert.rejects(dispatch(f.ctx, conn, 'git.autoMerge', { threadId: f.threadId, action: 'status' }), { code: 'permission_denied' });
    }
    await assert.rejects(f.client.call('git.autoMerge', { ...f.start, hours: 0 as 1 }), { code: 'invalid_params' });
    await assert.rejects(f.client.call('git.autoMerge', { ...f.start, snapshotId: 'old' }), { code: 'conflict' });
    await assert.rejects(f.arm(), /验证证据/);
    assert.equal(f.prompts.length, 0);
    await f.verify();
    await assert.rejects(f.arm(), /取消/);
    assert.equal(f.prompts.length, 1);
    assert.equal(f.controls.calls, 0);
    assert.equal((await f.status()).state, 'off');
    assert.ok(f.audit().includes('merge-rejected'));
  } finally { await f.close(); }
});

it('FR-GIT-07 取消或过期可撤销在途授权，旧任务编号不能取消后续授权，关闭服务不再提交', async () => {
  const f = await automaticFixture();
  let release!: () => void;
  let started = false;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  try {
    f.controls.confirmed = true;
    await f.verify();
    f.gate.ci = 'success';
    f.gate.ready = true;
    const first = await f.arm();
    assert.equal(first.state, 'waiting');
    f.ctx.mergeServices!.credential = async () => { started = true; await barrier; return 'fixture'; };
    const pending = f.ctx.autoMerge.tick();
    await waitFor(() => started, '等待读取凭据', 5000);
    const cancelled = await f.cancel(first.jobId);
    assert.equal(cancelled.state, 'stopped');
    assert.equal(cancelled.reason, 'cancelled');
    release();
    await pending;
    assert.equal(f.controls.calls, 0);
    const next = await f.arm();
    assert.equal(next.state, 'waiting');
    await assert.rejects(f.cancel(first.jobId), { code: 'conflict' });
    const expired = await f.tick(next.expiresAt);
    assert.equal(expired.reason, 'expired');
    await f.arm();
    await f.ctx.autoMerge.close();
    assert.equal((await f.tick()).reason, 'shutdown');
    assert.equal(f.writes.length, 0);
    assert.ok(f.audit().includes('auto-merge-stopped'));
  } finally { release(); await f.close(); }
});

it('FR-GIT-07 自动合并遇到检查失败、拒绝评审、已有平台任务、提交或目标变化时停止', async () => {
  const f = await automaticFixture();
  try {
    f.controls.confirmed = true;
    await f.verify();
    f.gate.ready = true;
    await f.arm();
    f.gate.ci = 'failure';
    assert.equal((await f.tick()).reason, 'checks');
    f.gate.ci = 'success';
    for (const key of ['reject', 'duplicate'] as const) {
      await f.arm();
      f.gate[key] = true;
      assert.equal((await f.tick()).reason, 'blocked');
      f.gate[key] = false;
    }
    await f.arm();
    f.controls.head = 'b'.repeat(40);
    assert.equal((await f.tick()).reason, 'changed');
    f.controls.head = f.head;
    await f.arm();
    f.controls.base = 'other';
    assert.equal((await f.tick()).reason, 'changed');
    f.controls.base = 'main';
    const preview = await f.client.call('git.previewSquash', f.params);
    await f.arm(preview.ticket);
    f.controls.suffix = 'edited';
    assert.equal((await f.tick()).reason, 'changed');
    await f.arm();
    f.controls.mutate = true;
    assert.equal((await f.tick()).reason, 'workspace');
    assert.equal(f.writes.length, 0);
  } finally { await f.close(); }
});

for (const lab of [true, false]) it('FR-GIT-07 ' + (lab ? 'GitLab' : 'GitHub') + ' 读取失败止损，平台拒绝或结果未知时绝不重发合并', async () => {
  const f = await automaticFixture(lab);
  try {
    f.controls.confirmed = true;
    await f.verify();
    f.gate.ready = true;
    f.gate.ci = 'success';
    await f.arm();
    f.gate.offline = true;
    assert.equal((await f.tick()).failures, 1);
    f.gate.offline = false;
    f.gate.incomplete = true;
    assert.equal((await f.tick()).failures, 2);
    assert.equal((await f.tick()).reason, 'read');
    assert.equal(f.writes.length, 0);
    f.gate.incomplete = false;
    for (const status of [409, 502]) {
      f.controls.status = status;
      await f.arm();
      const after = await f.tick();
      assert.equal(after.state, 'stopped');
      assert.equal(after.reason, status === 409 ? 'rejected' : 'uncertain');
      const count: number = f.writes.length;
      await f.tick();
      assert.equal(f.writes.length, count);
    }
    assert.equal(f.writes.length, 2);
    assert.ok(!f.audit().includes('merge-completed'));
  } finally { await f.close(); }
});

it('FR-GIT-07 自动合并已提交时不能再取消或发出第二次请求', async () => {
  const f = await automaticFixture();
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  try {
    f.controls.confirmed = true;
    f.gate.ready = true;
    f.gate.ci = 'success';
    await f.verify();
    const job = await f.arm();
    assert.equal(job.state, 'waiting');
    const api = f.ctx.mergeServices!;
    const request = api.request;
    api.request = async (url, options) => {
      if (options?.method === 'PUT') await barrier;
      return request(url, options);
    };
    const pending = f.ctx.autoMerge.tick();
    await waitFor(() => f.ctx.autoMerge.status(f.threadId).state === 'submitting', '等候合并请求', 5000);
    await assert.rejects(f.cancel(job.jobId), /已提交/);
    await f.ctx.autoMerge.tick();
    release();
    await pending;
    assert.equal(f.writes.length, 1);
    assert.equal((await f.status()).state, 'merged');
  } finally { release(); await f.close(); }
});

it('FR-GIT-07 手动同步发现目标分支变化，立即撤销等待中的授权', async () => {
  const f = await automaticFixture(true);
  try {
    f.controls.confirmed = true;
    await f.verify();
    await f.arm();
    f.controls.base = 'release';
    const refreshed = await f.client.call('git.refreshPr', { threadId: f.threadId, url: f.pr.url });
    assert.equal(refreshed.pr.snapshot?.baseBranch, 'release');
    const status = await f.status();
    assert.equal(status.state, 'stopped');
    assert.equal(status.reason, 'changed');
    await f.ctx.autoMerge.tick();
    assert.equal(f.writes.length, 0);
  } finally { await f.close(); }
});
