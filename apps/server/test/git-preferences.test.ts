import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type ProjectGitPreferences, type RpcResult } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { Db } from '../src/db.ts';
import { GIT_PREFERENCES_SCHEMA, projectGitOptions, saveProjectGitOptions } from '../src/workspace/git-preferences.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { git, makeRepo, scratch, write } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';

process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const defaults: ProjectGitPreferences = { branchPrefix: null, baseBranch: null, commitStyle: 'conventional', prStyle: 'conventional' };

function fixture(t: TestContext) {
  const tmp = scratch('git-prefs');
  const dir = realpathSync(tmp.dir);
  const root = makeRepo(dir);
  const start = () => createApp({ dataDir: join(dir, 'db'), idleReclaim: false, adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [] });
  let app = start();
  t.after(async () => { try { await app.close(); } finally { tmp.cleanup(); } });
  const call = (method: string, input: unknown, conn = local) => dispatch(app.ctx, conn, method, input);
  const open = (path: string) => call('project.open', { path });
  const read = (projectRoot = root) => call('git.preferences', { projectRoot }) as Promise<RpcResult<'git.preferences'>>;
  const save = (patch: Partial<ProjectGitPreferences>, expectedRevision = 0) => call(
    'git.savePreferences', { projectRoot: root, expectedRevision, preferences: { ...defaults, ...patch } },
  ) as Promise<RpcResult<'git.savePreferences'>>;
  const create = async (projectRoot = root) => (await call('thread.create', {
    cwd: projectRoot, projectRoot, driverId: 'fake', command: [process.execPath], worktree: 'new', title: 'Fix 工具栏',
  }) as RpcResult<'thread.create'>).thread;
  const associate = (id: string) => app.orchestrator.store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(id, JSON.stringify({
    id: '9', title: 'Test', url: 'https://github.com/example/project/pull/9', state: 'open', checks: 'none', hasConflicts: false,
  }));
  return { call, open, read, save, create, root, dir, associate, restart: async () => { await app.close(); app = start(); } };
}

it('FR-GIT-09 旧数据库升级保留默认值，只有明确保存才预选压缩合并', () => {
  const db = new Db(':memory:');
  try {
    db.ensureSchema('git-preferences', GIT_PREFERENCES_SCHEMA.slice(0, 1));
    db.raw.prepare('INSERT INTO project_git_preferences VALUES (?,?,?,?,?,?)').run('/repo',5,'team/','main','plain','conventional');
    db.ensureSchema('git-preferences', GIT_PREFERENCES_SCHEMA);
    const before = projectGitOptions(db, '/repo');
    const old = { ...defaults, branchPrefix: 'team/', baseBranch: 'main', commitStyle: 'plain' as const };
    assert.deepEqual(before, { revision: 5, preferences: old });
    assert.ok(saveProjectGitOptions(db, '/repo', { ...old, preselectSquash: true }, 5));
    assert.ok(saveProjectGitOptions(db, '/repo', old, 6));
    assert.equal(projectGitOptions(db, '/repo').preferences.preselectSquash, true);
    assert.ok(saveProjectGitOptions(db, '/repo', { ...old, preselectSquash: false }, 7));
    assert.deepEqual(projectGitOptions(db, '/repo').preferences, old);
  } finally { db.close(); }
});

it('FR-GIT-09 预选只随本机项目读回，不设置自动合并，也不替人提交或发起请求', async t => {
  const { root, open, read, save, create, call, associate, restart } = fixture(t);
  await open(root);
  const thread = await create();
  const target = { threadId: thread.id, source: 'uncommitted' };
  const review = (conn = local) => call('change.get', target, conn) as Promise<RpcResult<'change.get'>>;
  associate(thread.id);
  assert.equal((await review()).preselectSquash, undefined);
  await assert.rejects(call('git.savePreferences', { projectRoot: root, expectedRevision: 0,
    preferences: { ...defaults, preselectSquash: 'yes' } }), { code: 'invalid_params' });
  const saved = await save({ preselectSquash: true });
  await restart();
  assert.equal((await read()).preferences.preselectSquash, true);
  assert.equal((await review()).preselectSquash, true);
  assert.equal((await review({ ...local, sessionId: 'remote' })).preselectSquash, undefined);
  assert.equal((await call('git.autoMerge', { threadId: thread.id, action: 'status' }) as RpcResult<'git.autoMerge'>).state, 'off');
  await save({ preselectSquash: false }, saved.revision);
  assert.equal((await review()).preselectSquash, undefined);
});

it('FR-WS-01 不保存会被已有本地分支挡住的前缀，允许共用目录与同名标签', async t => {
  const { root, open, read, save, create } = fixture(t);
  await open(root);
  const before = await read();
  git(root, ['branch', 'team/mobile']);
  git(root, ['tag', 'team']);
  for (const branchPrefix of ['main', 'main/', 'team/mobile/', 'team/mobile/sub']) {
    await assert.rejects(save({ branchPrefix }), { code: 'invalid_params' });
  }
  assert.equal((await read()).revision, before.revision);
  const family = await save({ branchPrefix: 'team' });
  await save({ branchPrefix: 'team/mobile-alt' }, family.revision);
  const work = await create();
  assert.ok(work.branch?.startsWith('team/mobile-alt/'));
  assert.equal(git(root, ['branch', '--show-current']).trim(), 'main');
});

it('FR-WS-01 本机按项目保存，重启后从所选分支建工作树，保留项目配置和当前分支', async t => {
  const { root, open, read, save, restart, create, dir } = fixture(t);
  const other = makeRepo(dir, 'other');
  git(root, ['branch', 'release/1']);
  git(root, ['tag', 'release/1']);
  write(join(root, 'README.md'), 'main only\n');
  git(root, ['commit', '-qam', 'main only']);
  const config = JSON.stringify({ worktree: { branchPrefix: 'project', from: 'main' } });
  write(join(root, 'marina.json'), config);
  await open(root);
  await open(other);
  const initial = await read();
  assert.equal(initial.projectPrefix, 'project/');
  assert.equal(initial.projectBase, 'main');
  assert.equal(initial.currentBranch, 'main');
  assert.deepEqual(initial.branches.sort(), ['main', 'release/1']);
  assert.deepEqual(initial.preferences, defaults);
  const saved = await save({ branchPrefix: 'team/feat', baseBranch: 'release/1', commitStyle: 'plain' });
  assert.equal(saved.preferences.branchPrefix, 'team/feat/');
  await restart();
  assert.deepEqual(await read(), saved);
  assert.deepEqual((await read(other)).preferences, defaults);
  const first = await create();
  assert.match(first.branch!, /^team\/feat\/fix-工具栏-[0-9a-f]{6}$/);
  assert.equal(git(first.cwd, ['rev-parse', 'HEAD']), git(root, ['rev-parse', 'refs/heads/release/1']));
  assert.equal(git(root, ['branch', '--show-current']).trim(), 'main');
  assert.equal(readFileSync(join(root, 'marina.json'), 'utf8'), config);
  await save({}, saved.revision);
  const second = await create();
  assert.match(second.branch!, /^project\/fix-工具栏-/);
  assert.equal(git(second.cwd, ['rev-parse', 'HEAD']), git(root, ['rev-parse', 'main']));
  assert.equal(git(first.cwd, ['branch', '--show-current']).trim(), first.branch);
});

it('FR-REV-10 已暂存与 PR 说明分别沿用项目偏好，手工单次选择不改偏好', async t => {
  const { root, open, read, save, create, call } = fixture(t);
  await open(root);
  await save({ branchPrefix: '', baseBranch: '', commitStyle: 'plain' });
  const thread = await create();
  assert.match(thread.branch!, /^fix-工具栏-/);
  write(join(thread.cwd, 'src/a.js'), 'new contents\n');
  git(thread.cwd, ['add', 'src/a.js']);
  for (const source of ['staged', 'branch'] as const) {
    const target = { source, threadId: thread.id };
    const snapshot = await call('change.get', target) as RpcResult<'change.get'>;
    assert.equal(snapshot.draftStyle, source === 'branch' ? 'conventional' : 'plain');
    const text = async (style: string) => (await call('change.describe', {
      ...target, expectedHash: snapshot.hash, style,
    }) as RpcResult<'change.describe'>).text;
    const simple = (await text('plain')).split('\n')[0]!;
    const prefixed = (await text('conventional')).split('\n')[0]!;
    assert.notEqual(simple, prefixed);
    assert.equal((await text(snapshot.draftStyle!)).split('\n')[0], source === 'staged' ? simple : prefixed);
    const remote = await call('change.get', target, { ...local, sessionId: 'paired' }) as RpcResult<'change.get'>;
    assert.equal(remote.draftStyle, undefined);
  }
  assert.equal((await read()).preferences.commitStyle, 'plain');
  assert.equal(existsSync(join(root, 'marina.json')), false);
});

it('FR-OPS-01 两个窗口只允许一个保存，分支消失时不擅自改用当前提交', async t => {
  const { root, open, read, save, create } = fixture(t);
  await open(root);
  git(root, ['branch', 'stable']);
  const results = await Promise.allSettled([save({ baseBranch: 'stable', prStyle: 'plain' }), save({ baseBranch: 'stable' })]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(results.find(x => x.status === 'rejected')?.reason.code, 'conflict');
  git(root, ['branch', '-d', 'stable']);
  git(root, ['tag', 'stable']);
  const latest = await read();
  assert.ok(!latest.branches.includes('stable'));
  assert.equal(latest.preferences.baseBranch, 'stable');
  await assert.rejects(create(), { code: 'invalid_params' });
  await assert.rejects(save({ baseBranch: 'stable' }, latest.revision), { code: 'invalid_params' });
  await save({}, latest.revision);
  assert.ok((await create()).branch);
});

it('FR-OPS-01 只读、控制设备、单线程访客和未登记项目不能管理主机 Git 偏好', async t => {
  const { root, open, read, save, call, dir } = fixture(t);
  await assert.rejects(read(), { code: 'not_found' });
  await open(root);
  for (const conn of [
    { ...local, sessionId: 'controller' }, { ...local, restrictToThread: 'guest' },
    { ...local, transport: { facts: { loopback: true, tls: true }, source: 'test' } }, { ...local, scopes: [] },
  ]) {
    await assert.rejects(call('git.preferences', { projectRoot: root }, conn), { code: 'permission_denied' });
    await assert.rejects(call('git.savePreferences', { projectRoot: root, expectedRevision: 0, preferences: defaults }, conn), { code: 'permission_denied' });
  }
  const elsewhere = join(dir, 'not-git');
  mkdirSync(elsewhere);
  await open(elsewhere);
  await assert.rejects(read(elsewhere), { code: 'unsupported' });
  const nested = join(root, 'src');
  await open(nested);
  await assert.rejects(read(nested), { code: 'unsupported' });
  await assert.rejects(save({ baseBranch: 'not-here' }), { code: 'invalid_params' });
  for (const branchPrefix of ['.hidden', 'x//y', 'a.lock/x', '../wrong', '-bad', 'x..y', 'x'.repeat(65), 'x ']) {
    await assert.rejects(save({ branchPrefix }), { code: 'invalid_params' });
  }
  await assert.rejects(call('git.savePreferences', { projectRoot: root, expectedRevision: 0, preferences: { ...defaults, extra: 1 } }), { code: 'invalid_params' });
  await assert.rejects(call('git.savePreferences', { projectRoot: root, preferences: defaults }), { code: 'invalid_params' });
  assert.deepEqual((await read()).preferences, defaults);
});
