import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type RpcResult } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { git, makeRepo, scratch, write } from '../src/workspace/test-helpers.ts';
import { holdWorkspace } from '../src/workspace/usage.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';

const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const remote = { ...local, sessionId: 'paired' };
const day = 86_400_000;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
delete process.env.SHELL;

function fixture(t: TestContext) {
  const dir = scratch('retention');
  const dataDir = join(dir.dir, 'db');
  const cwd = makeRepo(dir.dir, '主项目');
  let now = Date.now();
  const boot = () => {
    const instance = createApp({ dataDir, idleReclaim: false, adapters: new Map([['fake', new FakeAdapter()]]) });
    t.mock.method(instance.orchestrator, 'now', () => now);
    return instance;
  };
  let app = boot();
  t.after(async () => { try { await app.close(); } finally { dir.cleanup(); } });
  const restart = async (listen = false) => {
    await app.close();
    app = boot();
    if (listen) await app.listen(0);
  };
  const core = () => app.orchestrator;
  const workspace = () => core().modules.workspace;
  const call = (name: string, input: unknown, conn = local) => dispatch(app.ctx, conn, name, input);
  const update = (patch: object) => call('settings.update', { patch });
  const list = async (threadId: string, conn = local) =>
    ((await call('git.worktrees', { threadId }, conn)) as RpcResult<'git.worktrees'>).worktrees[0];
  const archive = (threadId: string, options: object = {}, conn = local) =>
    call('thread.archive', { threadId, archived: true, ...options }, conn);
  const cancel = (threadId: string) => call('thread.archive', { threadId, archived: false });
  const check = () => workspace().retention.checkDue(core());
  const create = async (commit = true) => {
    const receipt = await call('thread.create', { cwd, projectRoot: cwd, driverId: 'fake', command: [process.execPath],
      title: '保留测试', worktree: 'new' }) as RpcResult<'thread.create'>;
    const item = workspace().getWorktree(receipt.thread.id);
    assert.ok(item);
    if (commit) {
      write(join(item.path, 'src/change'), '应保留\n');
      git(item.path, ['add', 'src/change']);
      git(item.path, ['commit', '-q', '-m', '新的提交']);
    }
    return item;
  };
  return { cwd, dataDir, core, workspace, restart, update, list, archive, cancel, check, create, call,
    time: () => now, advance: (ms: number) => { now += ms; } };
}

it('FR-WS-03 保留期以归档时刻为准，精确到期时可以清理未合并目录，提交与对话保留', async t => {
  const f = fixture(t);
  const tree = await f.create();
  const id = tree.threadId;
  const base = git(f.cwd, ['rev-parse', 'HEAD']);
  const tip = git(f.cwd, ['rev-parse', tree.branch]);
  assert.notEqual(tip, base);
  await f.update({ worktreeCleanup: 'keepDays', keepDays: 2 });
  const rule = (await f.list(id))?.archiveCleanup;
  assert.equal(rule?.mode, 'keepDays');
  assert.equal(rule.days, 2);
  const first = { expectedCleanup: rule.version, commandId: 'archive-once' };
  await f.archive(id, first);
  assert.deepEqual((await f.list(id))?.pendingCleanup, { mode: 'keepDays', eligibleAt: f.time() + 2 * day });
  assert.equal((await f.list(id))?.cleanupVersion, undefined);
  f.advance(2 * day - 1);
  await f.archive(id, first);
  await f.check();
  assert.ok(existsSync(tree.path));
  f.advance(1);
  await Promise.all([f.check(), f.check(), f.check()]);
  assert.equal(existsSync(tree.path), false);
  assert.equal(git(f.cwd, ['rev-parse', 'HEAD']), base);
  assert.equal(git(f.cwd, ['rev-parse', tree.branch]), tip);
  assert.equal(git(f.cwd, ['show', tree.branch + ':src/change']), '应保留\n');
  assert.equal(f.core().getThread(id)?.isArchived, true);
  assert.equal(f.core().getThread(id)?.branch, null);
  assert.equal(f.workspace().retention.pending(id), undefined);
  assert.equal(f.core().readEvents(id, 1, 30).filter(e => e.payload.type === 'thread.worktreeRemoved').length, 1);
});

it('FR-WS-03 归档后才合并时按策略清理，服务重启仍可执行，无需用户再点归档', async t => {
  const f = fixture(t);
  const tree = await f.create();
  await f.update({ worktreeCleanup: 'autoOnMerge' });
  const policy = (await f.list(tree.threadId))?.archiveCleanup;
  assert.equal(policy?.mode, 'autoOnMerge');
  await f.archive(tree.threadId, { expectedCleanup: policy.version });
  f.advance(100 * day);
  await f.check();
  assert.ok(existsSync(tree.path));
  await f.restart();
  assert.equal((await f.list(tree.threadId))?.pendingCleanup?.mode, 'autoOnMerge');
  git(f.cwd, ['merge', '--ff-only', '-q', tree.branch]);
  await f.restart(true);
  await waitFor(() => !existsSync(tree.path), '重启后处理已合并工作树');
  assert.equal(f.core().getThread(tree.threadId)?.branch, null);
});

it('FR-WS-03 默认询问、旧记录、单次保留、无读取权限和远程归档都不登记自动清理', async t => {
  const f = fixture(t);
  const plain = await f.create(false);
  await f.archive(plain.threadId);
  await f.update({ worktreeCleanup: 'keepDays', keepDays: 1 });
  const keep = await f.create(false);
  await f.archive(keep.threadId, { keepWorktree: true });
  const paired = await f.create(false);
  assert.equal((await f.list(paired.threadId, remote))?.archiveCleanup, undefined);
  const rule = (await f.list(paired.threadId))!.archiveCleanup!;
  await assert.rejects(f.archive(paired.threadId, { expectedCleanup: rule.version }, remote), { code: 'permission_denied' });
  await f.archive(paired.threadId, { keepWorktree: false }, remote);
  const limited = await f.create(false);
  await f.archive(limited.threadId, {}, { ...local, scopes: ['thread:write'] });
  const old = await f.create(false);
  f.core().store.db.raw.prepare('UPDATE worktrees SET checkout_key = NULL, merge_ref = NULL WHERE id = ?').run(old.id);
  await f.archive(old.threadId);
  await f.restart();
  f.advance(366 * day);
  await f.check();
  for (const item of [plain, keep, paired, limited, old]) {
    assert.ok(existsSync(item.path));
    assert.equal(f.workspace().retention.pending(item.threadId), undefined);
  }
});

it('FR-WS-03 跨窗口更改天数、策略或提交会拒绝旧确认，切回原设置不恢复已取消的计划', async t => {
  const f = fixture(t);
  const { threadId, path } = await f.create();
  await f.update({ worktreeCleanup: 'keepDays', keepDays: 7 });
  const confirm = { expectedCleanup: (await f.list(threadId))!.archiveCleanup!.version };
  await assert.rejects(f.archive(threadId, { expectedCleanup: 'bad' }), { code: 'invalid_params' });
  await assert.rejects(f.archive(threadId, { ...confirm, keepWorktree: true }), { code: 'invalid_params' });
  await f.update({ keepDays: 1 });
  await assert.rejects(f.archive(threadId, confirm), { code: 'conflict' });
  await f.update({ keepDays: 7 });
  git(path, ['commit', '--allow-empty', '-q', '-m', '确认后更新']);
  await assert.rejects(f.archive(threadId, confirm), { code: 'conflict' });
  assert.equal(f.core().getThread(threadId)?.isArchived, false);
  await f.archive(threadId);
  assert.ok(f.workspace().retention.pending(threadId));
  await f.update({ keepDays: 1 });
  assert.equal(f.workspace().retention.pending(threadId), undefined);
  await f.update({ keepDays: 7 });
  f.advance(10 * day);
  await f.check();
  assert.ok(existsSync(path));
  await f.cancel(threadId);
  await f.archive(threadId);
  await f.update({ worktreeCleanup: 'ask' });
  assert.equal(f.workspace().retention.pending(threadId), undefined);
});

it('FR-WS-03 取消归档后重新计时，正在异步核对时的取消立即生效', async t => {
  const f = fixture(t);
  const { threadId, path } = await f.create(false);
  await f.update({ worktreeCleanup: 'keepDays', keepDays: 1 });
  await f.archive(threadId);
  f.advance(day);
  const pending = f.check();
  await f.cancel(threadId);
  assert.equal(f.workspace().getWorktree(threadId)?.archivedAt, null);
  await f.archive(threadId);
  await pending;
  assert.equal(f.workspace().getWorktree(threadId)?.archivedAt, f.time());
  assert.ok(existsSync(path));
  f.advance(day - 1);
  await f.check();
  assert.ok(existsSync(path));
  f.advance(1);
  await f.check();
  assert.equal(existsSync(path), false);
});

it('FR-WS-03 到期也保护使用中的目录、忽略文件、未跟踪文件、锁与归档后新增的提交', async t => {
  const f = fixture(t);
  const { threadId, path } = await f.create();
  await f.update({ worktreeCleanup: 'keepDays', keepDays: 1 });
  await f.archive(threadId);
  f.advance(day);
  const release = holdWorkspace(f.core(), threadId);
  await f.check();
  assert.ok(existsSync(path));
  release();
  for (const file of ['node_modules/local.txt', 'notes.txt']) {
    write(join(path, file), '本机内容');
    await f.check();
    assert.equal(readFileSync(join(path, file), 'utf8'), '本机内容');
    rmSync(join(path, file.split('/')[0]!), { recursive: true });
  }
  git(f.cwd, ['worktree', 'lock', path]);
  await f.check();
  assert.ok(existsSync(path));
  git(f.cwd, ['worktree', 'unlock', path]);
  const previous = git(path, ['rev-parse', 'HEAD']).trim();
  git(path, ['commit', '--allow-empty', '-q', '-m', '归档后更新']);
  await f.check();
  assert.ok(existsSync(path));
  assert.equal(f.workspace().retention.pending(threadId), undefined);
  git(path, ['reset', '--soft', previous]);
  await f.check();
  assert.ok(existsSync(path), '分支又回到旧提交也不能恢复已失效的清理计划');
});

it('FR-WS-03 归档时若已经切换到同一提交的其他分支，不登记自动清理', async t => {
  const f = fixture(t);
  const tree = await f.create();
  await f.update({ worktreeCleanup: 'keepDays', keepDays: 1 });
  git(tree.path, ['checkout', '-qb', 'independent']);
  await f.archive(tree.threadId);
  assert.equal(f.workspace().retention.pending(tree.threadId), undefined);
  git(tree.path, ['checkout', '-q', tree.branch]);
  f.advance(day);
  await f.check();
  assert.ok(existsSync(tree.path));
});

it('FR-WS-03 设置文件损坏时不激活到期清理。无天数的配置按 30 天显示与执行', async t => {
  const f = fixture(t);
  const { threadId, path } = await f.create(false);
  await f.update({ worktreeCleanup: 'keepDays' });
  assert.equal((await f.list(threadId))?.archiveCleanup?.days, 30);
  await f.archive(threadId);
  writeFileSync(join(f.dataDir, 'settings.json'), '{"worktreeCleanup":"keepDays","keepDays":-1}');
  await f.restart(true);
  f.advance(366 * day);
  await f.check();
  assert.equal(f.core().settings().worktreeCleanup, 'ask');
  assert.ok(existsSync(path));
  assert.equal(f.workspace().retention.pending(threadId), undefined);
});
