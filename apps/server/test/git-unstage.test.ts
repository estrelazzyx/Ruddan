import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type RpcResult } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { git, makeRepo, scratch, write } from '../src/workspace/test-helpers.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import { FakeAdapter } from './fake-adapter.ts';

process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';

async function fixture(t: TestContext, unborn = false) {
  const tmp = scratch('unstage');
  const dir = realpathSync(tmp.dir);
  const repo = unborn ? join(dir, 'first') : makeRepo(dir);
  if (unborn) {
    mkdirSync(repo);
    git(repo, ['init', '-q', '-b', 'main']);
  }
  const app = createApp({ dataDir: join(dir, 'db'), idleReclaim: false, adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [] });
  const { url } = await app.listen(0);
  const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  t.after(async () => { client.dispose(); try { await app.close(); } finally { tmp.cleanup(); } });
  const threadId = (await client.call('thread.create', { driverId: 'fake', command: [process.execPath], cwd: repo })).thread.id;
  const read = () => client.call('change.get', { threadId, source: 'staged' });
  const undo = (snap: RpcResult<'change.get'>, ...paths: string[]) => client.call('git.unstage', { threadId, expectedHash: snap.hash, paths });
  const staged = () => git(repo, ['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean).sort();
  const pending = () => client.call('change.get', { threadId, source: 'uncommitted' });
  const stage = (snap: RpcResult<'change.get'>, ...paths: string[]) => client.call('git.stage', { threadId, expectedHash: snap.hash, paths });
  return { repo, read, undo, staged, app, threadId, pending, stage };
}

it('FR-GIT-01 按勾选路径撤销部分暂存，不回退工作区、不处理相似的文件名', async t => {
  const { repo, read, undo, staged } = await fixture(t);
  write(join(repo, 'src/a.js'), 'index\n');
  write(join(repo, '报告 [1]'), 'literal\n');
  write(join(repo, '报告 1'), 'unrelated\n');
  write(join(repo, '-new'), 'keep\n');
  git(repo, ['add', '-A']);
  write(join(repo, 'src/a.js'), 'index and working edits\n');
  const snap = await read();
  const head = git(repo, ['rev-parse', 'HEAD']);
  await undo(snap, 'src/a.js', '报告 [1]', '-new');
  assert.deepEqual(staged(), ['报告 1']);
  assert.equal(git(repo, ['show', ':报告 1']), 'unrelated\n');
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head);
  assert.equal(readFileSync(join(repo, 'src/a.js'), 'utf8'), 'index and working edits\n');
  assert.equal(readFileSync(join(repo, '报告 [1]'), 'utf8'), 'literal\n');
  assert.equal(readFileSync(join(repo, '-new'), 'utf8'), 'keep\n');
  await assert.rejects(undo(snap, '报告 1'), { code: 'conflict' });
  assert.deepEqual(staged(), ['报告 1']);
});

it('FR-GIT-01 撤销重命名和删除的暂存，磁盘上的新路径和删除状态保持原样', async t => {
  const { repo, read, undo, staged } = await fixture(t);
  renameSync(join(repo, 'README.md'), join(repo, '新说明.md'));
  rmSync(join(repo, 'src/a.js'));
  git(repo, ['add', '-A']);
  const snap = await read();
  assert.equal(snap.pkg.diff.find(f => f.path === '新说明.md')?.oldPath, 'README.md');
  await undo(snap, '新说明.md', 'src/a.js');
  assert.deepEqual(staged(), []);
  assert.equal(readFileSync(join(repo, '新说明.md'), 'utf8'), 'hello\n');
  for (const f of ['README.md', 'src/a.js']) assert.throws(() => readFileSync(join(repo, f)), { code: 'ENOENT' });
});

it('FR-GIT-01 未有首个提交时也能只撤销选中项', async t => {
  const { repo, read, undo, staged } = await fixture(t, true);
  for (const path of ['first', 'second']) write(join(repo, path), path);
  git(repo, ['add', '-A']);
  const snap = await read();
  assert.equal(snap.head, null);
  await undo(snap, 'first');
  assert.deepEqual(staged(), ['second']);
  assert.equal(readFileSync(join(repo, 'first'), 'utf8'), 'first');
});

it('FR-GIT-01 局部结果变化、非法路径、配对与访客都不写暂存区', async t => {
  const { repo, read, undo, staged, app, threadId } = await fixture(t);
  write(join(repo, 'new'), 'first');
  git(repo, ['add', 'new']);
  const snap = await read();
  const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
  for (const conn of [{ ...local, sessionId: 'paired' }, { ...local, restrictToThread: threadId }]) {
    await assert.rejects(dispatch(app.ctx, conn, 'git.unstage', { threadId, expectedHash: snap.hash, paths: ['new'] }), { code: 'permission_denied' });
  }
  for (const paths of [[], ['.'], ['../new'], ['new', 'not-staged'], ['*'], Array(201).fill('new')]) {
    await assert.rejects(undo(snap, ...paths), { code: 'invalid_params' });
  }
  write(join(repo, 'new'), 'later version');
  git(repo, ['add', 'new']);
  await assert.rejects(undo(snap, 'new'), { code: 'conflict' });
  assert.deepEqual(staged(), ['new']);
  assert.equal(git(repo, ['show', ':new']), 'later version');
});

it('FR-GIT-01 再次暂存改名后的编辑时保留已暂存的删除，不夹带其他文件', async t => {
  const { repo, pending, stage } = await fixture(t);
  renameSync(join(repo, 'README.md'), join(repo, 'guide.md'));
  git(repo, ['add', '-A']);
  write(join(repo, 'guide.md'), 'hello\nx\n');
  write(join(repo, 'unrelated.txt'), 'keep untracked\n');
  const snapshot = await pending();
  assert.equal(snapshot.pkg.diff.find(file => file.path === 'guide.md')?.oldPath, 'README.md');
  await stage(snapshot, 'guide.md');
  assert.equal(git(repo, ['show', ':guide.md']), 'hello\nx\n');
  assert.equal(git(repo, ['ls-files', '--', 'README.md', 'unrelated.txt']), '');
});

it('FR-GIT-01 单选已暂存的删除不把其他文件加入暂存区', async t => {
  const { repo, pending, stage, staged } = await fixture(t);
  git(repo, ['rm', '-q', 'README.md']);
  write(join(repo, 'new.txt'), 'keep untracked\n');
  await stage(await pending(), 'README.md');
  assert.deepEqual(staged(), ['README.md']);
});

it('FR-GIT-01 文件替代已移除的暂存目录时，不覆盖暂存区独有的子路径', async t => {
  const { repo, pending, stage, staged } = await fixture(t);
  write(join(repo, 'draft/child'), 'in index\n');
  git(repo, ['add', 'draft/child']);
  rmSync(join(repo, 'draft'), { recursive: true });
  write(join(repo, 'draft'), 'working tree only\n');
  const snapshot = await pending();
  assert.deepEqual(snapshot.pkg.diff.map(file => file.path), ['draft']);
  await assert.rejects(stage(snapshot, 'draft'), { code: 'conflict' });
  assert.deepEqual(staged(), ['draft/child']);
  assert.equal(git(repo, ['show', ':draft/child']), 'in index\n');
});

for (const direction of ['文件变目录', '目录变文件']) {
  it('FR-GIT-01 所选暂存不能扩大到未勾选的项目 · ' + direction, async t => {
    const { repo, pending, stage, staged } = await fixture(t);
    const path = direction === '文件变目录' ? 'README.md' : 'src';
    const child = path + (path === 'src' ? '/a.js' : '/part');
    rmSync(join(repo, path), { recursive: true });
    write(join(repo, path === 'src' ? path : child), 'unrelated replacement\n');
    write(join(repo, 'untouched.txt'), 'untouched\n');
    const current = await pending();
    for (const select of [path, child]) {
      await assert.rejects(stage(current, select), { code: 'conflict' });
      assert.deepEqual(staged(), []);
    }
    await stage(current, child, path);
    assert.deepEqual(staged(), [path, child]);
  });
}

it('FR-GIT-01 不覆盖工作区差异中已看不到的暂存内容', async t => {
  const { repo, pending, stage, staged } = await fixture(t);
  write(join(repo, 'draft'), 'index-only\n');
  git(repo, ['add', 'draft']);
  rmSync(join(repo, 'draft'));
  write(join(repo, 'draft/child'), 'not saved yet\n');
  const snapshot = await pending();
  assert.deepEqual(snapshot.pkg.diff.map(file => file.path), ['draft/child']);
  await assert.rejects(stage(snapshot, 'draft/child'), { code: 'conflict' });
  assert.deepEqual(staged(), ['draft']);
  assert.equal(git(repo, ['show', ':draft']), 'index-only\n');
});

it('FR-GIT-01 路径从文件变目录时必须同时勾选受影响的条目', async t => {
  const { repo, read, undo, staged } = await fixture(t);
  rmSync(join(repo, 'README.md'));
  write(join(repo, 'README.md/part'), 'new contents\n');
  git(repo, ['add', '-A']);
  const snap = await read();
  for (const path of ['README.md', 'README.md/part']) {
    await assert.rejects(undo(snap, path), { code: 'conflict' });
    assert.deepEqual(staged(), ['README.md', 'README.md/part']);
  }
  await undo(snap, 'README.md', 'README.md/part');
  assert.deepEqual(staged(), []);
  assert.equal(readFileSync(join(repo, 'README.md/part'), 'utf8'), 'new contents\n');
});
