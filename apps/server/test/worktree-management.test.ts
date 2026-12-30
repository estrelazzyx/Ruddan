import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, RpcError, type RpcParams, type RpcResult, type WorktreeInfo } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { TerminalStore } from '../src/terminal/store.ts';
import { holdWorkspace } from '../src/workspace/usage.ts';
import { unchanged } from '../src/workspace/checkout.ts';
import { Workspace } from '../src/workspace/index.ts';
import { WORKSPACE_SCHEMA } from '../src/workspace/schema.ts';
import { git, makeRepo, openDb, scratch, write } from '../src/workspace/test-helpers.ts';
import { waitFor } from './helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
delete process.env.SHELL;
const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, follow() {}, catchUp() {}, unfollow: () => true };
const denied = (code: string) => (error: unknown) => error instanceof RpcError && error.code === code;
const confirmed = (tree: WorktreeInfo) => {
  assert.ok(tree.cleanupVersion);
  return { threadId: tree.threadId, confirm: true, expectedVersion: tree.cleanupVersion } as const;
};
function setup(t: TestContext) {
  const dir = scratch('worktrees-rpc');
  const cwd = realpathSync(makeRepo(dir.dir, '目录 with spaces'));
  const app = createApp({ dataDir: join(dir.dir, 'db'), adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [] });
  t.after(async () => { await app.close(); dir.cleanup(); });
  const core = app.orchestrator;
  const db = core.store.db;
  const call = (method: string, input: unknown = {}, conn: Connection = local) => dispatch(app.ctx, conn, method, input);
  let count = 0;
  async function create() {
    const { thread } = await call('thread.create', { driverId: 'fake', command: [process.execPath],
      title: '核对 ' + ++count, cwd, projectRoot: cwd, worktree: 'new' }) as RpcResult<'thread.create'>;
    const record = core.modules.workspace.getWorktree(thread.id);
    assert.ok(record);
    return record;
  }
  async function list(params: RpcParams<'git.worktrees'> = {}, conn = local) {
    return (await call('git.worktrees', params, conn) as RpcResult<'git.worktrees'>).worktrees;
  }
  async function info(threadId: string) {
    const rows = await list({ threadId });
    assert.equal(rows.length, 1);
    return rows[0]!;
  }
  async function merged() {
    const record = await create();
    git(record.path, ['commit', '-q', '--allow-empty', '-m', '已完成的任务']);
    git(cwd, ['merge', '-q', '--ff-only', record.branch]);
    return record;
  }
  return { cwd, core, db, create, merged, call, list, info, ctx: app.ctx };
}

describe('FR-WS-04 工作树管理（隔离的本地临时仓库）', () => {
  it('原有数据库追加列后保持旧记录，反复启动不重复迁移', t => {
    const dir = scratch('worktree-v1');
    const db = openDb(dir.dir);
    t.after(() => { db.close(); dir.cleanup(); });
    db.ensureSchema('workspace', WORKSPACE_SCHEMA.slice(0, 1));
    db.raw.prepare(`INSERT INTO worktrees(id, thread_id, project_root, path, branch, created_at, install_status)
      VALUES ('old', 'prior', ?, ?, 'feature', 1, 'not-needed')`).run(dir.dir, join(dir.dir, 'old'));
    for (let i = 0; i < 2; i++) {
      const previous = new Workspace(db).getWorktree('prior');
      assert.equal(previous?.id, 'old');
      assert.equal(previous?.mergeRef, null);
      assert.equal(previous?.checkoutKey, null);
    }
  });

  it('自动合并或 PR 监视仍开启时阻止清理，取消后重新核对', async t => {
    const { merged, info, call, db, ctx } = setup(t);
    const { threadId } = await merged();
    const params = confirmed(await info(threadId));
    const url = 'https://example.invalid/example/test/pull/123';
    const target = { url, head: 'a'.repeat(40), base: 'main', squash: false, expiresAt: Date.now() + 60000 };
    const job = ctx.autoMerge.arm(threadId, target, '{}', async () => 'waiting-checks');
    assert.ok(job.state === 'waiting');
    assert.equal((await info(threadId)).cleanupBlocked, 'busy');
    await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    ctx.autoMerge.cancel(threadId, job.jobId);
    assert.ok((await info(threadId)).cleanupVersion);
    db.raw.prepare('INSERT INTO thread_pr VALUES(?, ?)').run(threadId, JSON.stringify({
      url, id: '123', title: 'demo', state: 'open', checks: 'pending', hasConflicts: false,
      snapshot: { id: 'snapshot', head: target.head, at: Date.now(), checks: [], comments: [], incomplete: [],
        reviewIds: [], requiredPassed: false, inMergeQueue: false },
    }));
    ctx.prWatch.configure(threadId, { threadId, action: 'start', url, snapshotId: 'snapshot', maxWakes: 2, maxFailures: 1 });
    assert.equal((await info(threadId)).cleanupBlocked, 'busy');
    await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    ctx.prWatch.remove(threadId);
    assert.ok((await info(threadId)).cleanupVersion);
  });

  it('按线程列出占用，清理后保留分支、提交、主目录和对话，旧线程不在同名路径启动', async t => {
    const { cwd, core, create, merged, call, list, info } = setup(t);
    const a = await merged();
    const b = await create();
    const [first, second] = await list();
    assert.equal(first?.threadId, a.threadId);
    assert.equal(first.threadTitle, '核对 1');
    assert.equal(first.path, a.path);
    assert.equal(first.baseBranch, 'main');
    assert.equal(first.status, 'merged');
    assert.equal(first.diskBytes, (await core.modules.workspace.diskUsage(a.path)).bytes);
    assert.ok(first.diskBytes > 0 && !first.diskEstimate);
    assert.equal(second?.cleanupBlocked, 'unmerged');
    assert.ok(!second?.cleanupVersion);
    assert.equal((await info(b.threadId)).threadId, b.threadId);
    assert.deepEqual(await list({ threadId: 'missing' }), []);
    await assert.rejects(call('git.cleanupWorktree', { ...confirmed(first), threadId: b.threadId }), denied('conflict'));
    const before = git(cwd, ['rev-parse', a.branch]);
    const params = confirmed(first);
    const results = await Promise.allSettled([call('git.cleanupWorktree', params), call('git.cleanupWorktree', params)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(existsSync(a.path), false);
    assert.equal(existsSync(b.path), true);
    assert.equal(git(cwd, ['rev-parse', a.branch]), before);
    assert.equal(git(cwd, ['rev-parse', 'HEAD']), before);
    assert.equal(readFileSync(join(cwd, 'README.md'), 'utf8'), 'hello\n');
    assert.deepEqual((await list()).map(w => w.threadId), [b.threadId]);
    const threadId = a.threadId;
    assert.equal(core.getThread(threadId)?.branch, null);
    assert.deepEqual(core.readEvents(threadId, 1, 10).map(e => e.payload.type), ['thread.created', 'thread.worktreeRemoved']);
    await assert.rejects(call('git.cleanupWorktree', params), denied('not_found'));
    write(join(a.path, 'new'), '新目录');
    await assert.rejects(call('thread.send', { threadId, text: '测试' }), denied('conflict'));
    await assert.rejects(call('thread.retry', { threadId }), denied('conflict'));
    await assert.rejects(call('checkpoint.revert', { threadId, checkpointId: '1', allowShared: true }), denied('conflict'));
    await assert.rejects(call('change.get', { threadId }), denied('conflict'));
    assert.equal(readFileSync(join(a.path, 'new'), 'utf8'), '新目录');
  });

  it('访客不能列目录，配对仅看摘要，本机也需要权限、版本和明确确认', async t => {
    const { merged, call, list, info, cwd } = setup(t);
    const a = await merged();
    const params = confirmed(await info(a.threadId));
    const guest = { ...local, restrictToThread: a.threadId };
    const remote = { ...local, sessionId: 'paired' };
    await assert.rejects(list({}, guest), denied('permission_denied'));
    await assert.rejects(call('git.cleanupWorktree', params, guest), denied('permission_denied'));
    const [tree] = await list({}, remote);
    assert.equal(tree?.cleanupBlocked, 'localOnly');
    assert.ok(tree && !tree.path.includes(cwd) && !tree.path.includes('/') && !tree.cleanupVersion);
    await assert.rejects(call('git.cleanupWorktree', params, remote), denied('permission_denied'));
    await assert.rejects(call('git.cleanupWorktree', params, { ...local, scopes: ['thread:read'] }), denied('permission_denied'));
    await assert.rejects(list({}, { ...local, scopes: ['thread:write'] }), denied('permission_denied'));
    await assert.rejects(call('git.cleanupWorktree', { threadId: a.threadId }), denied('confirmation_required'));
    await assert.rejects(call('git.cleanupWorktree', { ...params, path: cwd }), denied('invalid_params'));
    await assert.rejects(call('git.cleanupWorktree', { ...params, confirm: 'true' }), denied('confirmation_required'));
    await assert.rejects(call('git.cleanupWorktree', { ...params, expectedVersion: 'a'.repeat(64) }), denied('conflict'));
    await assert.rejects(call('git.worktrees', { threadId: '' }), denied('invalid_params'));
    assert.ok(existsSync(a.path));
  });

  it('确认后出现未跟踪、已忽略、已暂存、已修改、隐式跳过的文件均保留', async t => {
    const { merged, info, call } = setup(t);
    const a = await merged();
    const params = confirmed(await info(a.threadId));
    const check = async (file: string, content: string) => {
      await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
      assert.equal((await info(a.threadId)).cleanupBlocked, 'dirty');
      assert.equal(readFileSync(file, 'utf8'), content);
    };
    for (const name of ['new.txt', 'node_modules/ignored.txt']) {
      const file = join(a.path, name);
      write(file, name);
      await check(file, name);
      rmSync(join(a.path, name.split('/')[0]!), { recursive: true });
    }
    const readme = join(a.path, 'README.md');
    git(a.path, ['update-index', '--assume-unchanged', 'README.md']);
    write(readme, '私有改动');
    await check(readme, '私有改动');
    git(a.path, ['update-index', '--no-assume-unchanged', 'README.md']);
    await check(readme, '私有改动');
    git(a.path, ['add', 'README.md']);
    await check(readme, '私有改动');
    assert.equal(git(a.path, ['show', ':README.md']), '私有改动');
  });

  it('最终复核也能发现上一轮异步检查后才出现的索引标记和 Git 操作', async t => {
    const { merged, info } = setup(t);
    const tree = await merged();
    const { expectedVersion } = confirmed(await info(tree.threadId));
    const stillValid = () => unchanged(tree, expectedVersion);
    assert.equal(stillValid(), true);
    const admin = git(tree.path, ['rev-parse', '--absolute-git-dir']).trim();
    for (const name of ['index.lock', 'CHERRY_PICK_HEAD', 'locked']) {
      const file = join(admin, name);
      write(file, '');
      assert.equal(stillValid(), false, name);
      rmSync(file);
    }
    assert.equal(stillValid(), true);
    git(tree.path, ['update-index', '--skip-worktree', 'README.md']);
    const file = join(tree.path, 'README.md');
    write(file, '只在本机保存');
    assert.equal(git(tree.path, ['status', '--porcelain']), '');
    assert.equal(stillValid(), false);
    assert.equal(readFileSync(file, 'utf8'), '只在本机保存');
  });

  it('基准绑定创建时的分支，项目切换分支不能触发删除，基准前进要求重新确认', async t => {
    const { create, info, call, cwd } = setup(t);
    const a = await create();
    git(a.path, ['commit', '--allow-empty', '-q', '-m', '仅在 feature 上']);
    git(cwd, ['checkout', '-q', '-b', 'other']);
    git(cwd, ['merge', '-q', '--ff-only', a.branch]);
    assert.equal((await info(a.threadId)).cleanupBlocked, 'unmerged');
    git(cwd, ['checkout', '-q', 'main']);
    git(cwd, ['merge', '-q', '--ff-only', a.branch]);
    const params = confirmed(await info(a.threadId));
    git(cwd, ['commit', '--allow-empty', '-q', '-m', '更新 main']);
    await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    const current = await info(a.threadId);
    assert.notEqual(current.cleanupVersion, params.expectedVersion);
    git(a.path, ['commit', '--allow-empty', '-q', '-m', '未合入']);
    await assert.rejects(call('git.cleanupWorktree', confirmed(current)), denied('conflict'));
    assert.ok(existsSync(a.path));
  });

  it('保留 Git 锁、切换过分支的目录和移走后出现的同名链接', async t => {
    const { merged, info, call, cwd } = setup(t);
    const a = await merged();
    const params = confirmed(await info(a.threadId));
    git(cwd, ['worktree', 'lock', '--reason', '保留', a.path]);
    assert.equal((await info(a.threadId)).cleanupBlocked, 'locked');
    await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    git(cwd, ['worktree', 'unlock', a.path]);
    git(a.path, ['checkout', '-q', '-b', 'other']);
    assert.equal((await info(a.threadId)).cleanupBlocked, 'ownership');
    await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    git(a.path, ['checkout', '-q', a.branch]);
    renameSync(a.path, a.path + '-moved');
    symlinkSync(cwd, a.path, 'dir');
    await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    assert.equal((await info(a.threadId)).diskEstimate, 'unknown');
    assert.ok(existsSync(join(cwd, '.git')));
    assert.ok(existsSync(a.path + '-moved'));
  });

  it('终端、后台任务、并发中的验证与其他线程在使用时不可清理', async t => {
    const { merged, info, core, db, call } = setup(t);
    const a = await merged();
    const id = a.threadId;
    const params = confirmed(await info(id));
    const busy = async () => {
      assert.equal((await info(id)).cleanupBlocked, 'busy');
      await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    };
    const first = holdWorkspace(core, id);
    const second = holdWorkspace(core, id);
    first();
    await busy();
    second();
    core.noteBackground(id, 'worker', true);
    await busy();
    core.noteBackground(id, 'worker', false);
    const sessions = new TerminalStore(db);
    sessions.upsert({ id: 'test', kind: 'user', threadId: 'other', pid: null, cwd: join(a.path, 'src'), command: ['fake'],
      cols: 80, rows: 24, createdAt: Date.now(), endedAt: null, exitCode: null, exitSignal: null, endReason: null });
    await busy();
    sessions.remove('test');
    assert.ok((await info(id)).cleanupVersion);
    await call('thread.create', { driverId: 'fake', command: [process.execPath], cwd: join(a.path, 'src') });
    assert.equal((await info(id)).cleanupBlocked, 'shared');
    await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    assert.ok(existsSync(a.path));
  });

  it('实际会话仍连接或等待人答复时，不会移除已合并的干净目录', async t => {
    const { merged, info, core, call } = setup(t);
    const a = await merged();
    const threadId = a.threadId;
    const params = confirmed(await info(threadId));
    await call('thread.send', { threadId, text: 'ask-question' });
    await waitFor(() => core.getThread(threadId)?.status === 'waiting', '问题进入等待状态');
    assert.ok(core.hasSession(threadId));
    assert.equal((await info(threadId)).cleanupBlocked, 'busy');
    await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    assert.ok(existsSync(a.path));
  });

  it('归档询问默认保留，自动清理也尊重本次保留、远程限制和忽略文件', async t => {
    const { merged, call, core, info } = setup(t);
    const a = await merged();
    const threadId = a.threadId;
    await call('thread.archive', { threadId });
    assert.ok(existsSync(a.path));
    await call('thread.archive', { threadId, archived: false });
    await call('settings.update', { patch: { worktreeCleanup: 'autoOnMerge' } });
    await assert.rejects(call('thread.archive', { threadId, keepWorktree: 'yes' }), denied('invalid_params'));
    await call('thread.archive', { threadId, keepWorktree: true });
    assert.ok(existsSync(a.path));
    await call('thread.archive', { threadId, archived: false });
    await call('thread.archive', { threadId }, { ...local, sessionId: 'paired' });
    assert.ok(existsSync(a.path));
    await call('thread.archive', { threadId, archived: false });
    const ignored = join(a.path, 'node_modules', '本地配置');
    write(ignored, '未提交');
    await call('thread.archive', { threadId });
    assert.equal(readFileSync(ignored, 'utf8'), '未提交');
    assert.equal((await info(threadId)).cleanupBlocked, 'dirty');
    await call('thread.archive', { threadId, archived: false });
    rmSync(join(a.path, 'node_modules'), { recursive: true });
    await call('thread.archive', { threadId });
    assert.ok(!existsSync(a.path));
    assert.equal(core.getThread(threadId)?.isArchived, true);
    assert.equal(core.readEvents(threadId, 1, 30).at(-1)?.payload.type, 'thread.worktreeRemoved');
  });

  it('不把先前版本缺失的目录身份推测为有效，错配主目录也不移除', async t => {
    const { merged, info, db, call, cwd } = setup(t);
    const a = await merged();
    const params = confirmed(await info(a.threadId));
    db.raw.prepare('UPDATE worktrees SET checkout_key = NULL, merge_ref = NULL WHERE id = ?').run(a.id);
    const legacy = await info(a.threadId);
    assert.equal(legacy.cleanupBlocked, 'unknownBase');
    assert.ok(legacy.diskBytes > 0 && !legacy.cleanupVersion);
    await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    db.raw.prepare('UPDATE worktrees SET path = ?, checkout_key = ?, merge_ref = ? WHERE id = ?')
      .run(cwd, a.checkoutKey, a.mergeRef, a.id);
    assert.equal((await info(a.threadId)).cleanupBlocked, 'ownership');
    await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    assert.ok(existsSync(join(cwd, 'README.md')));
    assert.ok(existsSync(a.path));
  });

  it('相同路径、分支与提交重新建出的目录也不能沿用旧确认', async t => {
    const { merged, info, call, cwd } = setup(t);
    const a = await merged();
    const params = confirmed(await info(a.threadId));
    git(cwd, ['worktree', 'remove', '--', a.path]);
    git(cwd, ['worktree', 'add', '-q', a.path, a.branch]);
    assert.equal((await info(a.threadId)).cleanupBlocked, 'ownership');
    await assert.rejects(call('git.cleanupWorktree', params), denied('conflict'));
    assert.ok(existsSync(join(a.path, 'README.md')));
  });
});
