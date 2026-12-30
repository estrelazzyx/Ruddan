import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { dispatch } from '../src/rpc.ts';
import { LOCAL_CONNECTION_SCOPES } from '@marina/contracts';
import type { PullRequest } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { makeRepo, scratch } from '../src/workspace/test-helpers.ts';
import { readPr } from '../src/pr-status.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';

const url = 'https://github.com/example/demo/pull/12';
function pr(): PullRequest {
  return { url, id: '12', title: 'demo', state: 'open', checks: 'pending', hasConflicts: false,
    snapshot: { id: randomUUID(), head: 'a'.repeat(40), at: Date.now(), checks: [], comments: [], incomplete: [],
      reviewIds: [], requiredPassed: false, inMergeQueue: false } };
}

async function fixture() {
  const temp = scratch('pr-watch');
  const cwd = makeRepo(temp.dir, 'repo');
  const fake = new FakeAdapter();
  const initial = pr();
  let read = async () => initial;
  async function launch() {
    const app = createApp({ dataDir: temp.dir, adapters: new Map([['fake', fake]]), knownBinaries: [], readWatchedPr: () => read() });
    const { url } = await app.listen(0);
    const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    return { app, client, async close() { client.dispose(); await app.close(); } };
  }
  let app = await launch();
  const threadId = (await app.client.call('thread.create', { driverId: 'fake', command: [process.execPath], cwd, mode: 'supervised' })).thread.id;
  app.app.orchestrator.store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(threadId, JSON.stringify(initial));
  const target = { threadId, url };
  const status = () => app.client.call('git.prWatch', { ...target, action: 'status' });
  return {
    threadId, target, fake, status,
    get client() { return app.client; },
    get ctx() { return app.app.ctx; },
    async restart() { await app.close(); app = await launch(); },
    async start(maxWakes = 6, maxFailures = 2) {
      return app.client.call('git.prWatch', { ...target, snapshotId: (await status()).snapshotId!, action: 'start', maxWakes, maxFailures });
    },
    tick(next: PullRequest | (() => Promise<PullRequest>)) {
      read = typeof next === 'function' ? next : async () => next;
      return app.app.ctx.prWatch.tick();
    },
    async close() { await app.close(); temp.cleanup(); },
  };
}

it('FR-INB-10、FR-GIT-05 · 后台监视收到 PR 合并时只唤醒依赖一次', async () => {
  const f = await fixture();
  try {
    await f.start();
    const caller = (await f.client.call('thread.create', {
      driverId: 'fake', command: [process.execPath], cwd: f.ctx.orchestrator.getThread(f.threadId)!.cwd,
    })).thread;
    await f.client.call('thread.wait', { threadId: caller.id, expectedLastSeq: caller.lastSeq,
      source: { kind: 'thread', threadId: f.threadId } });
    await f.client.call('thread.send', { threadId: f.threadId, clientMessageId: randomUUID(), text: 'check' });
    assert.equal(f.ctx.orchestrator.getThread(f.threadId)?.waitingFor?.reason, 'pr-open');
    assert.equal(f.ctx.orchestrator.getThread(caller.id)?.status, 'waiting');
    await f.restart();
    await f.tick({ ...pr(), state: 'merged' });
    assert.equal(f.ctx.orchestrator.getThread(caller.id)?.status, 'idle');
    await f.tick({ ...pr(), state: 'merged' });
    const { items } = await f.client.call('inbox.list', {});
    assert.equal(items.filter(item => item.kind === 'waiting' && item.threadId === caller.id).length, 1);
    assert.equal(f.fake.sessions.length, 1);
  } finally { await f.close(); }
});

it('FR-GIT-05 真实 RPC 开启、重启、忽略评论、同轮聚合、限额暂停与复位', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.status()).state, 'off');
    await assert.rejects(f.start(0), { code: 'invalid_params' });
    assert.equal((await f.start(1)).state, 'watching');
    await f.restart();
    assert.equal((await f.status()).maxWakes, 1);
    const comments = pr();
    comments.snapshot!.comments.push({ author: 'external', body: 'untrusted', location: null, timestamp: 1 });
    await f.tick(comments);
    assert.equal(f.fake.sessions.length, 0);
    const changed = pr();
    changed.snapshot!.checks.push({ name: 'untrusted', status: 'failed', summary: 'untrusted' });
    changed.snapshot!.reviewIds = ['7'];
    changed.hasConflicts = true;
    await f.tick(changed);
    await f.tick(changed);
    assert.equal((await f.status()).wakes, 1);
    const writes = f.fake.sessions[0]!.received;
    assert.equal(writes.length, 1);
    assert.match(writes[0]!, /检查失败.*出现合并冲突.*新评审/);
    assert.doesNotMatch(writes[0]!, /untrusted/);
    const passed = pr();
    passed.snapshot!.requiredPassed = true;
    await f.tick(passed);
    assert.equal((await f.status()).reason, 'limit');
    assert.equal(writes.length, 1);
    await f.restart();
    assert.equal((await f.status()).reason, 'limit');
    await f.start();
    const queued = pr();
    queued.snapshot!.inMergeQueue = true;
    await f.tick(queued);
    assert.equal((await f.status()).wakes, 1);
    await f.tick({ ...pr(), state: 'merged' });
    assert.equal((await f.status()).state, 'off');
  } finally { await f.close(); }
});

it('FR-GIT-05 读取失败止损、停用使在途响应失效、审批期间不自动答复', async () => {
  const f = await fixture();
  try {
    await f.start();
    let calls = 0;
    const offline = async () => { calls++; throw new Error('sensitive'); };
    await f.tick(offline);
    await f.tick(offline);
    await f.tick(offline);
    assert.equal(calls, 2);
    assert.equal((await f.status()).reason, 'read');
    await f.start();
    const before = (await f.status()).snapshotId;
    const change = { ...pr(), hasConflicts: true };
    let finish!: (next: PullRequest) => void;
    const pending = new Promise<PullRequest>(resolve => { finish = resolve; });
    const tick = f.tick(() => pending);
    await f.client.call('git.prWatch', { ...f.target, action: 'stop' });
    finish(change);
    await tick;
    assert.equal((await f.status()).snapshotId, before);
    await f.start();
    await f.client.call('thread.send', { threadId: f.threadId, text: 'ask-permission', clientMessageId: 'ask' });
    await f.tick(change);
    assert.equal((await f.status()).pending, true);
    assert.deepEqual(f.fake.sessions[0]?.received, ['write:ask-permission']);
    assert.equal((await f.client.call('inbox.list', {})).items.length, 1);
    await f.client.call('thread.archive', { threadId: f.threadId });
    assert.equal((await f.status()).state, 'off');
  } finally { await f.close(); }
});

it('FR-GIT-05 GitHub 从同一提交读取必需检查和合并队列，忽略普通评论及不完整结果', async () => {
  let more = false;
  let head = 'a'.repeat(40);
  let reads = 0;
  const fetchPr = () => readPr(pr(), async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/pulls/12')) return Response.json({ number: 12, state: 'open', head: { sha: 'a'.repeat(40) } });
    if (path.endsWith('/reviews')) return Response.json([{ id: 3, state: 'APPROVED' }, { id: 4, state: 'COMMENTED' }]);
    if (path === '/graphql') {
      reads++;
      assert.equal(options?.redirect, 'error');
      assert.deepEqual(JSON.parse(String(options?.body)).variables, { owner: 'example', name: 'demo', number: 12 });
      return Response.json({ data: { repository: { pullRequest: {
        headRefOid: head, isInMergeQueue: true, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: more },
          nodes: [{ isRequired: true, conclusion: 'SUCCESS' }, { isRequired: false, state: 'FAILURE' }] } },
      } } } });
    }
    return Response.json([]);
  }, async () => 'mock');
  const snap = (await fetchPr()).snapshot!;
  assert.deepEqual(snap.reviewIds, ['3']);
  assert.equal(snap.requiredPassed, true);
  assert.equal(snap.inMergeQueue, true);
  more = true;
  assert.equal((await fetchPr()).snapshot?.requiredPassed, undefined);
  head = 'b'.repeat(40);
  assert.equal((await fetchPr()).snapshot?.inMergeQueue, undefined);
  assert.equal(reads, 3);
});

it('FR-GIT-05 模式扩大立即暂停，不能在非监督模式重开，旧快照不能授权新监视', async () => {
  const f = await fixture();
  try {
    const id = (await f.status()).snapshotId!;
    await f.start();
    const update = pr();
    update.title = 'updated';
    await f.tick(update);
    await assert.rejects(f.client.call('git.prWatch', { ...f.target, action: 'start', maxWakes: 3,
      maxFailures: 2, snapshotId: id }), { code: 'conflict' });
    await f.client.call('thread.setMode', { threadId: f.threadId, mode: 'autoAcceptEdits' });
    assert.equal((await f.status()).reason, 'mode');
    await assert.rejects(f.start(), { code: 'unsupported' });
    await f.tick({ ...pr(), hasConflicts: true });
    assert.equal(f.fake.sessions.length, 0);
  } finally { await f.close(); }
});

it('FR-GIT-05 远程连接无权启停，失败检查按提交去重，新提交重新计数', async () => {
  const f = await fixture();
  try {
    await f.start();
    await assert.rejects(dispatch(f.ctx, {
      scopes: LOCAL_CONNECTION_SCOPES, sessionId: 'remote', catchUp() {}, follow() {}, unfollow: () => true,
    }, 'git.prWatch', { ...f.target, action: 'stop' }), { code: 'permission_denied' });
    const failed = pr();
    failed.snapshot!.checks.push({ name: 'lint', status: 'failed', summary: 'failed' });
    await f.tick(failed);
    await f.tick(pr());
    await f.tick(failed);
    assert.equal((await f.status()).wakes, 1);
    const moved = structuredClone(failed);
    moved.snapshot!.head = 'b'.repeat(40);
    moved.snapshot!.id = randomUUID();
    await f.tick(moved);
    assert.equal((await f.status()).wakes, 2);
  } finally { await f.close(); }
});
