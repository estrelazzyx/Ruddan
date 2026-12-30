import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import type { RaceComparison, RaceSummary, RpcParams } from '@marina/contracts';
import { git } from '../src/workspace/test-helpers.ts';
import { Runs } from '../src/race/runs.ts';
import { FakeSession } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';
import { local } from './provider-fixture.ts';

const controller = { ...local, sessionId: 'paired', scopes: ['thread:read','thread:write','terminal:operate'] as const };
const viewer = { ...controller, scopes: ['thread:read'] as const };
const read = (dir: string, ...args: string[]) => git(dir, args).trim();
const head = (dir: string) => read(dir, 'rev-parse', 'HEAD');
const file = 'src/a.js';
const a = 'export const total = (x, y) => x + y;\n';
const b = 'export function total(x, y) {\n  return x + y;\n}\n';
const candidates = [
  { driverId: 'codex', model: 'gpt-5.5', effort: 'high' },
  { driverId: 'claude', model: 'claude-sonnet-5-6', effort: 'max' },
];

type Host = Awaited<ReturnType<typeof jobHost>>;
type Effect = (cwd: string, n: number, host: Host) => void;
const modify: Effect = (dir, i) => {
  writeFileSync(join(dir, file), i === 0 ? a : b);
  if (i === 0) git(dir, ['commit','-q','-am','candidate A']);
};

async function fixture(t: TestContext, edit: Effect = modify) {
  const host = await jobHost(t, {}, [], ['codex', 'claude']);
  const parent = await host.create();
  const threadId = parent.id;
  const base = head(host.repo);
  const input: RpcParams<'race.create'> = {
    threadId, commandId: randomUUID(), title: '求和', prompt: '实现两数相加', candidates,
  };
  const starts: string[] = [];
  const original = FakeSession.prototype.write;
  t.mock.method(FakeSession.prototype, 'write', function(this: FakeSession, ...args: Parameters<typeof original>) {
    const dir = realpathSync(this.input.cwd);
    assert.notEqual(dir, host.repo);
    assert.ok(dir.startsWith(realpathSync(host.dir) + '/'));
    starts.push(head(dir));
    edit(dir, candidates.findIndex(item => item.model === this.input.model), host);
    return original.apply(this, args);
  });
  const create = async () => (await host.call('race.create', input)).race;
  const list = async () => (await host.call('race.list', { threadId })).races;
  const delegate = () => host.app.orchestrator.delegation!.list(threadId).tasks;
  const ref = (race: RaceSummary) => ({ threadId, raceId: race.raceId });
  const wait = async (race: RaceSummary) => {
    await waitFor(() => race.lanes.every(l => delegate().some(task => task.taskId === l.taskId &&
      ['completed','failed','stopped'].includes(task.state))), '等待候选结束并保存回合', 15000);
    return host.call('race.compare', ref(race));
  };
  const plan = (race: RaceSummary, lane: RaceComparison, remote?: string) => host.call('race.publishPlan',
    { ...ref(race), taskId: lane.taskId, expectedVersion: lane.version!, remote });
  const dir = (item: RaceComparison) => host.app.orchestrator.getThread(item.childThreadId!)!.cwd;
  return { host, parent, threadId, base, input, starts, create, list, delegate, wait, plan, dir, ref };
}

it('FR-ORG-12 · 正式 RPC 同起点、独立监督工作树与真实差异，未提交胜者只建本地分支', async t => {
  const f = await fixture(t);
  const { host, input, base } = f;
  const [first, again] = await Promise.all([f.create(), f.create()]);
  assert.equal(again.raceId, first.raceId);
  assert.equal(first.lanes.length, 2);
  assert.equal(first.state, 'running');
  const ref = f.ref(first);
  const { race, lanes } = await f.wait(first);
  assert.deepEqual(f.starts, [base, base]);
  assert.equal(race.state, 'finished');
  assert.equal(race.base, base);
  assert.deepEqual(lanes.map(l => [l.state, l.blocked, l.eligible]), [['completed', null, true], ['completed', null, true]]);
  const [one, two] = [lanes[0]!, lanes[1]!];
  assert.notEqual(f.dir(one), f.dir(two));
  assert.deepEqual(lanes.map(l => [l.additions, l.deletions, l.includesUncommitted]), [[1,1,false],[3,1,true]]);
  for (const [i, lane] of lanes.entries()) {
    const child = host.app.orchestrator.getThread(lane.childThreadId!)!;
    const chosen = candidates[i]!;
    assert.deepEqual([child.workspace, child.mode, child.model, child.effort], ['worktree','supervised',chosen.model,chosen.effort]);
    assert.equal(lane.diff[0]?.path, file);
    assert.ok(lane.diff[0]?.hunks[0]?.lines.some(l => l.type === 'add' && l.text.includes('total')));
    assert.deepEqual((i ? host.claude : host.codex).sessions[0]!.received, ['write:' + input.prompt]);
  }
  await assert.rejects(host.call('race.create', { ...input, prompt: '另一项' }), { code: 'conflict' });
  assert.equal((await f.list()).length, 1);
  const before = git(f.dir(two), ['status','--porcelain']);
  const plan = await f.plan(race, two);
  assert.equal(plan.includesUncommitted, true);
  assert.equal(plan.sourceHead, base);
  assert.equal(read(host.repo, 'branch', '--list', plan.branch), '');
  const submitted = { ...ref, ticket: plan.ticket };
  const { race: published } = await host.call('race.publish', submitted);
  assert.equal(published.published?.head, plan.head);
  assert.equal(published.published?.taskId, two.taskId);
  assert.equal(published.state, 'published');
  assert.equal(git(host.repo, ['show', plan.branch + ':' + file]), b);
  assert.equal(read(host.repo, 'rev-parse', plan.branch + '^'), base);
  assert.equal(head(host.repo), base);
  assert.equal(read(host.repo, 'status','--porcelain'), '');
  assert.equal(head(f.dir(two)), base);
  assert.equal(git(f.dir(two), ['status','--porcelain']), before);
  assert.equal(head(f.dir(one)), one.head);
  assert.equal(readFileSync(join(f.dir(one), file), 'utf8'), a);
  await assert.rejects(host.call('race.publish', submitted), { code: 'confirmation_required' });
  await host.restart();
  const replay = await f.create();
  assert.deepEqual(replay.published, published.published);
  assert.equal(f.starts.length, 2);
  assert.equal(f.delegate().length, 2);
  assert.equal((await f.list()).length, 1);
  await assert.rejects(f.plan(race, one), { code: 'conflict' });
});

function receipts(host: Host, threadId: string) {
  return host.events(threadId).flatMap(message => message.type === 'notice' &&
    message.message.includes('竞速胜出方案') ? [message.message] : []);
}

function addLocalRemote(host: Host) {
  const destination = join(host.dir, 'test-remote.git');
  git(host.repo, ['init','--bare','-q',destination]);
  git(host.repo, ['remote','add','origin',destination]);
  return destination;
}

it('FR-ORG-12 · 整组预检，拒绝重复或无效候选和未声明的跨环境字段，不先启动部分智能体', async t => {
  const f = await fixture(t);
  const { host, input } = f;
  const [first, second] = [candidates[0]!, candidates[1]!];
  for (const change of [
    { candidates: [first] }, { candidates: [first, { ...first, effort: 'low' }] },
    { candidates: [first,second,first,second,first] }, { prompt: '  ' },
    { environmentId: 'other' }, { candidates: [first, { ...second, project: 'other' }] },
    { candidates: [first, { ...second, model: ' -bad' }] },
  ]) await assert.rejects(host.raw('race.create', { ...input, ...change }), { code: 'invalid_params' });
  await assert.rejects(host.call('race.create', { ...input, candidates: [first, { ...second, effort: 'invalid' }] }),
    { code: 'unsupported' });
  await assert.rejects(host.call('race.create', { ...input, candidates: [first, { ...second, providerInstanceId: 'gone' }] }),
    { code: 'not_found' });
  assert.deepEqual(f.starts, []);
  assert.deepEqual(f.delegate(), []);
  assert.deepEqual(await f.list(), []);
  assert.equal(read(host.repo,'worktree','list','--porcelain').split('worktree ').length, 2);
});

it('FR-ORG-12 · 配对控制可发起，只读可比较，访客隔离，预览、发布和取消只限本机', async t => {
  const f = await fixture(t);
  const { host, input, threadId } = f;
  const repo = addLocalRemote(host);
  const guest = { ...controller, restrictToThread: threadId };
  const other = await host.create();
  const denied = { code: 'permission_denied' };
  await assert.rejects(host.call('race.list', { threadId }, guest), denied);
  for (const conn of [guest, viewer, { ...controller, scopes:['thread:read','thread:write'] as const }]) {
    await assert.rejects(host.call('race.create', input, conn), denied);
  }
  const { race } = await host.call('race.create', input, controller);
  const params = f.ref(race);
  const comparison = await f.wait(race);
  const first = comparison.lanes[0]!;
  assert.equal(first.eligible, true);
  assert.deepEqual(comparison.remotes, ['origin']);
  await assert.rejects(host.call('race.compare', params, guest), denied);
  await assert.rejects(host.call('race.compare', { ...params, threadId: other.id }), { code: 'not_found' });
  assert.equal((await host.call('race.list', { threadId },viewer)).blocked, undefined);
  const visible = await host.call('race.compare', params, viewer);
  assert.deepEqual(visible.remotes, []);
  assert.deepEqual(visible.lanes[0]!.diff, first.diff);
  assert.equal(JSON.stringify(visible).includes(repo), false);
  const child = first.childThreadId!;
  assert.equal((await host.call('race.list', {threadId: child})).blocked, 'managed');
  await assert.rejects(host.call('race.create', { ...input, threadId: child, commandId: randomUUID() }), denied);
  const confirm = { ...params, taskId: first.taskId, expectedVersion: first.version! };
  const { ticket, branch } = await host.call('race.publishPlan', confirm);
  for (const conn of [guest, viewer, controller, { ...local, transport:{ source:'127.0.0.1', facts:{loopback:true,tls:false} } }]) {
    await assert.rejects(host.call('race.publishPlan', confirm, conn), denied);
    await assert.rejects(host.call('race.cancelPublish', { ...params, ticket }, conn), denied);
    await assert.rejects(host.call('race.publish', { ...params, ticket }, conn), denied);
  }
  await host.call('race.cancelPublish', { ...params, ticket });
  await assert.rejects(host.call('race.publish', { ...params, ticket }), { code: 'confirmation_required' });
  assert.equal(read(host.repo,'branch','--list',branch), '');
  assert.equal(read(repo, 'for-each-ref', 'refs/heads/'), '');
});

it('FR-ORG-12 · 对比后换成同增删行数的内容，或只改暂存区，不发布陈旧预览', async t => {
  const f = await fixture(t);
  const { host } = f;
  const { race, lanes } = await f.wait(await f.create());
  const lane = lanes[1]!;
  const cwd = f.dir(lane);
  const first = await f.plan(race, lane);
  const request = (ticket: string) => host.call('race.publish', { ...f.ref(race), ticket });
  const before = read(cwd, 'diff', '--numstat');
  writeFileSync(join(cwd, file), b.replace(' + ', ' - '));
  assert.equal(read(cwd, 'diff', '--numstat'), before);
  await assert.rejects(request(first.ticket), { code: 'conflict' });
  const compare = () => host.call('race.compare', f.ref(race));
  const stale = (await compare()).lanes[1]!;
  assert.equal(stale.blocked, 'changed');
  assert.equal(stale.eligible, false);
  assert.equal(stale.version, null);
  assert.deepEqual(stale.diff, lane.diff);
  await assert.rejects(f.plan(race, lane), { code: 'conflict' });
  writeFileSync(join(cwd, file), b);
  const fresh = (await compare()).lanes[1]!;
  assert.equal(fresh.eligible, true);
  const again = await f.plan(race, fresh);
  git(cwd,['add','--',file]);
  await assert.rejects(request(again.ticket), { code: 'conflict' });
  assert.equal(git(cwd, ['show', ':' + file]), b);
  assert.equal(read(host.repo, 'branch', '--list', first.branch), '');
  assert.equal((await f.list())[0]!.published, undefined);
});

it('FR-ORG-12 · 远端显式选择后只新建胜者分支，并发确认仅一次，重启不重推', async t => {
  const f = await fixture(t);
  const { host } = f;
  const remote = addLocalRemote(host);
  const { race, lanes } = await f.wait(await f.create());
  const first = lanes[0]!;
  const plan = await f.plan(race, first, 'origin');
  assert.equal(plan.head, first.head);
  assert.equal(plan.remote, 'origin');
  assert.equal(read(remote, 'for-each-ref'), '');
  const submit = () => host.call('race.publish', { ...f.ref(race), ticket: plan.ticket });
  const replies = await Promise.allSettled([submit(), submit()]);
  assert.equal(replies.filter(r => r.status === 'fulfilled').length, 1);
  const published = (await f.list())[0]!.published!;
  assert.equal(published.taskId, first.taskId);
  assert.equal(published.remoteState, 'sent');
  const messages = receipts(host, f.threadId);
  assert.equal(messages.length, 1);
  assert.ok(messages[0]!.includes(plan.branch));
  assert.match(messages[0]!, /已推送到 origin/);
  assert.doesNotMatch(messages[0]!, /待核实/);
  assert.equal(read(remote, 'for-each-ref', '--format=%(refname) %(objectname)'), 'refs/heads/' + plan.branch + ' ' + first.head);
  assert.equal(git(remote, ['show', plan.branch + ':' + file]), a);
  git(remote, ['update-ref', '-d', 'refs/heads/' + plan.branch]);
  await host.restart();
  assert.deepEqual((await f.list())[0]!.published, published);
  await assert.rejects(submit(), { code: 'confirmation_required' });
  assert.equal(read(remote, 'for-each-ref'), '');
  assert.deepEqual(receipts(host, f.threadId), messages);
  assert.equal(f.starts.length, 2);
});

it('FR-ORG-12 · 启动过程中项目分支向前移动，候选仍锁定同一个提交，主对话可一并停止', async t => {
  const f = await fixture(t, () => {});
  const { host, input, threadId, base } = f;
  input.prompt = 'hang';
  const pause = host.pauseNextLaunch();
  const race = await f.create();
  try {
    await waitFor(pause.entered, '首个提供方正在准备');
    assert.equal((await host.call('race.list', { threadId })).blocked, 'active');
    await assert.rejects(host.call('race.create', { ...input, commandId: randomUUID() }), { code: 'conflict' });
    git(host.repo, ['commit','-q','--allow-empty','-m','advance after confirming']);
    assert.notEqual(head(host.repo), base);
  } finally { pause.release(); }
  await waitFor(() => f.delegate().filter(task => task.state === 'running').length === 2, '两个独立对话运行', 15000);
  assert.deepEqual(f.starts, [base, base]);
  const during = await host.call('race.compare', f.ref(race));
  assert.deepEqual(during.lanes.map(lane => lane.blocked), ['running','running']);
  await host.call('thread.stop', { threadId });
  const ended = await f.wait(race);
  assert.equal(ended.race.state, 'finished');
  assert.deepEqual(ended.lanes.map(lane => [lane.state, lane.eligible]), [['stopped',false],['stopped',false]]);
  assert.equal((await host.call('race.list', { threadId })).blocked, null);
  assert.equal(host.app.orchestrator.hasBackground(threadId), false);
  await host.restart();
  assert.equal((await f.create()).state, 'finished');
  assert.equal(f.starts.length, 2);
});

it('FR-ORG-12 · 启动失败的候选可重试，另一方案的旧比较随尝试变更失效', async t => {
  const f = await fixture(t);
  const { host, threadId } = f;
  host.codex.failNextSpawn = true;
  const before = await f.wait(await f.create());
  const [failed, valid] = [before.lanes[0]!, before.lanes[1]!];
  assert.equal(failed.state,'failed');
  assert.equal(valid.eligible, true);
  const plan = await f.plan(before.race, valid);
  const op = { threadId, taskId: failed.taskId, attemptId: failed.attemptId!, action: 'retry' as const };
  await host.call('delegation.control', { ...op, commandId: randomUUID() });
  const after = await f.wait(before.race);
  assert.notEqual(after.lanes[0]!.attemptId, failed.attemptId);
  assert.deepEqual(after.lanes.map(lane => lane.eligible), [true,true]);
  assert.equal(after.lanes[1]!.attemptId, valid.attemptId);
  assert.notEqual(after.lanes[1]!.version, valid.version);
  await assert.rejects(host.call('race.publish', { ...f.ref(before.race), ticket: plan.ticket }), { code: 'conflict' });
  assert.equal(read(host.repo,'branch','--list',plan.branch), '');
  assert.equal(f.starts.length, 2);
});

it('FR-ORG-12 · 一方失败时另一方可人工胜出，发布后不允许重启落败候选', async t => {
  const f = await fixture(t);
  f.host.codex.failNextSpawn = true;
  const { race, lanes } = await f.wait(await f.create());
  const [failed, complete] = [lanes[0]!, lanes[1]!];
  const { ticket } = await f.plan(race, complete);
  const result = await f.host.call('race.publish', { ...f.ref(race), ticket });
  assert.equal(result.race.published?.taskId, complete.taskId);
  await assert.rejects(f.host.call('delegation.control', {
    threadId: f.threadId, commandId: randomUUID(), taskId: failed.taskId, attemptId: failed.attemptId!, action: 'retry',
  }), { code: 'conflict' });
  assert.equal(f.starts.length, 1);
});

it('FR-ORG-12 · 超时、重启清除预览，子对话随后追问不得替换用户已核对过的回合', async t => {
  let writes = 0;
  const f = await fixture(t, (dir, i, host) => {
    if (++writes === 3) writeFileSync(join(dir, file), 'const later = true;\n');
    else modify(dir, i, host);
  });
  const { host } = f;
  const { race, lanes } = await f.wait(await f.create());
  const original = lanes[1]!;
  let now = host.app.orchestrator.now();
  t.mock.method(host.app.orchestrator, 'now', () => now);
  const plan = await f.plan(race, original);
  const submit = (ticket: string) => host.call('race.publish', { ...f.ref(race), ticket });
  now = plan.expiresAt;
  await assert.rejects(submit(plan.ticket), { code: 'confirmation_required' });
  const second = await f.plan(race, original);
  await host.restart();
  await assert.rejects(submit(second.ticket), { code: 'confirmation_required' });
  const restored = await host.call('race.compare', f.ref(race));
  assert.equal(restored.lanes[1]!.version, original.version);
  const third = await f.plan(race, restored.lanes[1]!);
  const threadId = original.childThreadId!;
  await host.call('thread.send', { threadId, text: '单独继续对话' });
  await waitFor(() => f.starts.length === 3, '已在原候选子对话中追问');
  await assert.rejects(submit(third.ticket), { code: 'conflict' });
  const status = await host.call('race.compare', f.ref(race));
  assert.equal(status.lanes[1]!.eligible, false);
  assert.equal(status.lanes[1]!.version, null);
  assert.deepEqual(status.lanes[1]!.diff, original.diff, '原始交付与新对话的文字不能混在一起');
  assert.equal(status.lanes[1]!.blocked, 'changed');
  await host.restart();
  assert.deepEqual((await host.call('race.compare', f.ref(race))).lanes[1]!.diff, original.diff);
  assert.equal(status.lanes[0]!.eligible, true);
  assert.equal(read(host.repo,'branch','--list',third.branch), '');
});

it('FR-ORG-12 · 同一驱动可选不同模型，保留中文文件名、未跟踪内容与重命名', async t => {
  const name = '中文 文件.txt';
  const moved = 'src/调整.js';
  const f = await fixture(t, (dir, i) => {
    if (i === 0) git(dir, ['mv','--',file,moved]);
    else writeFileSync(join(dir, name), '对比前先看正文\n');
  });
  f.input.candidates = [candidates[0]!, { driverId: 'codex', model: 'other-model' }];
  const { lanes } = await f.wait(await f.create());
  assert.deepEqual(lanes.map(lane => lane.eligible), [true, true]);
  assert.equal(lanes[0]!.diff[0]!.path, moved);
  assert.equal(lanes[0]!.diff[0]!.oldPath, file);
  assert.equal(lanes[1]!.diff[0]!.path, name);
  assert.equal(lanes[1]!.diff[0]!.hunks[0]!.lines[0]!.text, '对比前先看正文');
});

it('FR-ORG-12 · 四个候选并存，空白、二进制和过大改动均不可成为发布目标', async t => {
  const f = await fixture(t, (dir, i, host) => {
    const model = [...host.codex.sessions, ...host.claude.sessions].find(s => realpathSync(s.input.cwd) === dir)?.input.model;
    if (model === 'big') writeFileSync(join(dir, file), 'z'.repeat(530_000));
    else if (model === 'bin') writeFileSync(join(dir, 'new.bin'), Buffer.from([0,18,3,0]));
    else if (i === 1) writeFileSync(join(dir, file), b);
  });
  f.input.candidates = [...candidates, { driverId:'codex', model:'big' }, { driverId:'claude', model:'bin' }];
  const result = await f.wait(await f.create());
  assert.equal(new Set(result.lanes.map(lane => lane.childThreadId)).size, 4);
  assert.deepEqual(result.lanes.map(lane => lane.blocked), ['empty', null, 'large','binary']);
  assert.deepEqual(result.lanes.map(lane => lane.eligible), [false,true,false,false]);
});

it('FR-ORG-12 · 尊重项目配置的起点，主工作区的后续提交、暂存改动和未跟踪文件留在原地', async t => {
  const f = await fixture(t);
  const { host, base } = f;
  const projectRoot = host.repo;
  git(projectRoot,['branch','stable', base]);
  const { preferences, revision } = await host.call('git.preferences',{projectRoot});
  await host.call('git.savePreferences',{ projectRoot, expectedRevision:revision,
    preferences:{...preferences, baseBranch:'stable', branchPrefix:'solutions/'} });
  const path = join(projectRoot, 'README.md');
  writeFileSync(path,'项目主分支较新\n');
  git(projectRoot,['commit','-q','-am','update main']);
  const main = head(projectRoot);
  writeFileSync(path,'主工作区暂存\n');
  git(projectRoot,['add','README.md']);
  writeFileSync(path,'主工作区未暂存\n');
  writeFileSync(join(projectRoot,'notes.txt'),'主工作区额外文件\n');
  const before = git(projectRoot, ['status','--porcelain']);
  const { race, lanes } = await f.wait(await f.create());
  assert.equal(race.baseRef,'refs/heads/stable');
  assert.equal(race.base, base);
  assert.deepEqual(f.starts, [base,base]);
  for (const lane of lanes) {
    assert.ok(lane.branch?.startsWith('solutions/'));
    assert.equal(readFileSync(join(f.dir(lane),'README.md'), 'utf8'), 'hello\n');
    assert.deepEqual(lane.diff.map(change => change.path),[file]);
  }
  const plan = await f.plan(race, lanes[0]!);
  await host.call('race.publish', { ...f.ref(race), ticket:plan.ticket });
  assert.equal(read(projectRoot,'rev-parse',plan.branch+'^'),base);
  assert.equal(head(projectRoot),main);
  assert.equal(git(projectRoot,['show',':README.md']),'主工作区暂存\n');
  assert.equal(readFileSync(path, 'utf8'),'主工作区未暂存\n');
  assert.equal(git(projectRoot, ['status','--porcelain']), before);
});

it('FR-ORG-12 · 主机执行中重启，保留未知与占位，原请求不重发，人工核实每个候选后再开放', async t => {
  const f = await fixture(t, () => {});
  f.input.prompt = 'hang';
  const { host, threadId } = f;
  const original = await f.create();
  await waitFor(() => f.delegate().filter(task => task.state === 'running').length === 2, '两个候选已启动', 15000);
  await host.restart();
  const after = await f.create();
  assert.equal(after.raceId, original.raceId);
  assert.deepEqual(after.lanes.map(lane => lane.state), ['unknown','unknown']);
  assert.equal((await host.call('race.list', { threadId })).blocked, 'active');
  const comparison = await host.call('race.compare', f.ref(original));
  assert.ok(comparison.lanes.every(lane => !lane.eligible && !lane.version));
  for (const lane of after.lanes) {
    const control = { threadId, taskId: lane.taskId, attemptId: lane.attemptId! };
    await assert.rejects(host.call('delegation.control', { ...control, commandId: randomUUID(), action:'retry' }), { code:'conflict' });
    await host.call('delegation.control', { ...control, commandId: randomUUID(), action:'confirmStopped', exitCode:0 });
  }
  const result = await host.call('race.list', { threadId });
  assert.equal(result.races[0]!.state,'finished');
  assert.equal(result.blocked, null);
  assert.equal(f.starts.length, 2);
  assert.equal(host.codex.sessions.length+host.claude.sessions.length, 2);
});

it('FR-ORG-12 · 读取候选时关闭主机，先收回在途读取，重开后可正常查看且未重投', async t => {
  const f = await fixture(t);
  const { host } = f;
  const { race, lanes } = await f.wait(await f.create());
  const workspace = host.app.orchestrator.modules.workspace;
  const get = workspace.getWorktree.bind(workspace);
  let restart: Promise<void> | undefined;
  let reads = 0;
  t.mock.method(workspace, 'getWorktree', (id: string) => {
    const result = get(id);
    if (id === lanes[0]!.childThreadId && ++reads === 1) {
      // 读到首个工作树后立即关机。不是用任意延时来猜测 Git 何时结束。
      queueMicrotask(() => { restart = host.restart(); });
    }
    return result;
  });
  const ref = f.ref(race);
  try {
    await assert.rejects(host.call('race.compare', ref), { code: 'unavailable' });
    assert.ok(restart);
  } finally {
    await restart;
  }
  const current = await host.call('race.compare', ref);
  assert.deepEqual(current.lanes.map(lane => lane.diff), lanes.map(lane => lane.diff));
  assert.equal(f.starts.length, 2);
});

it('FR-ORG-12 · 已确认的推送在关机前保留最终回执，主机重开不丢记录', async t => {
  const f = await fixture(t);
  const { host } = f;
  const remote = addLocalRemote(host);
  const { race, lanes } = await f.wait(await f.create());
  const plan = await f.plan(race, lanes[0]!, 'origin');
  const original = Runs.prototype.save;
  let restart: Promise<void> | undefined;
  t.mock.method(Runs.prototype, 'save', function(this: Runs, ...args: Parameters<typeof original>) {
    original.apply(this, args);
    if (args[1].remoteState === 'uncertain') queueMicrotask(() => { restart = host.restart(); });
  });
  try {
    const { race: saved } = await host.call('race.publish', { ...f.ref(race), ticket: plan.ticket });
    assert.equal(saved.published?.remoteState, 'sent');
    assert.ok(restart);
  } finally { await restart; }
  assert.equal((await f.list())[0]!.published?.remoteState, 'sent');
  assert.equal(read(remote, 'rev-parse', plan.branch), plan.head);
  assert.equal(f.starts.length, 2);
});

it('FR-ORG-12 · 普通目录、空仓库和仓库子目录在发起前就标明不可用，不生成失败任务', async t => {
  const host = await jobHost(t);
  const plain = join(host.dir, 'plain');
  const empty = join(host.dir, 'empty');
  mkdirSync(plain);
  git(host.repo, ['init','-q','-b','main',empty]);
  for (const path of [plain, empty, join(host.repo, 'src')]) {
    const { project: { root: projectRoot } } = await host.call('project.open', { path });
    const { thread } = await host.call('thread.create', {
      projectRoot, worktree: 'root', title: '当前目录', driverId: 'claude', command: ['claude'],
    });
    const threadId = thread.id;
    assert.equal((await host.call('race.list', { threadId })).blocked, 'project', path);
    await assert.rejects(host.call('race.create', {
      threadId, commandId: randomUUID(), prompt:'不会实际发起', candidates: [{driverId:'codex'}, {driverId:'claude'}],
    }), { code:'conflict' });
    assert.equal((await host.call('delegation.list',{ threadId })).tasks.length, 0);
    if (path === empty) {
      git(empty, ['commit','-q','--allow-empty','-m','init']);
      assert.equal((await host.call('race.list', { threadId })).blocked, null, '首次提交后可直接重试');
    }
  }
  assert.equal(host.codex.sessions.length + host.claude.sessions.length, 0);
});

it('FR-ORG-12 · 远端已有同名分支，只告知一次本地已保存且远端待核实，不误报成功', async t => {
  const f = await fixture(t);
  const { host } = f;
  const remote = addLocalRemote(host);
  const { race, lanes } = await f.wait(await f.create());
  const preview = await f.plan(race, lanes[0]!, 'origin');
  git(host.repo, ['push','-q','origin','HEAD:refs/heads/' + preview.branch]);
  const { race: result } = await host.call('race.publish', { ...f.ref(race), ticket:preview.ticket });
  assert.equal(result.published?.remoteState,'uncertain');
  assert.equal(read(remote,'rev-parse',preview.branch), f.base);
  assert.equal(read(host.repo,'rev-parse',preview.branch), preview.head);
  const messages = receipts(host, f.threadId);
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, /已建本地分支.*待核实/);
  assert.doesNotMatch(messages[0]!, /已推送/);
  await host.restart();
  assert.equal((await f.list())[0]!.published?.remoteState,'uncertain');
  assert.deepEqual(receipts(host, f.threadId), messages);
  assert.equal(read(remote,'rev-parse',preview.branch), f.base);
});
