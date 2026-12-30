import assert from 'node:assert/strict';
import { linkSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { RpcParams, RpcResult } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { workspaceHeld } from '../src/workspace/usage.ts';
import { git, makeRepo, scratch, write } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { local } from './provider-fixture.ts';

async function fixture(t: TestContext, plain = false) {
  const dir = realpathSync(scratch('project-files').dir);
  const dataDir = join(dir, 'state');
  const root = join(dir, 'project');
  if (plain) mkdirSync(root);
  else makeRepo(dir, 'project');
  const app = createApp({ dataDir, knownBinaries: [], idleReclaim: false, adapters: new Map([['fake', new FakeAdapter()]]) });
  t.after(async () => {
    try { await app.close(); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 4 }); }
  });
  const create = async (projectRoot?: string, worktree: 'root' | 'new' = 'root') => {
    const result = await dispatch(app.ctx, local, 'thread.create', {
      ...(projectRoot ? { projectRoot } : { cwd: root }), worktree, driverId: 'fake', command: [process.execPath],
      title: '文件视图',
    }) as RpcResult<'thread.create'>;
    return result.thread;
  };
  const { id } = await create(root);
  const list = (params: Partial<RpcParams<'workspace.files'>> = {}, conn: Connection = local) =>
    dispatch(app.ctx, conn, 'workspace.files', { threadId: id, ...params }) as Promise<RpcResult<'workspace.files'>>;
  const get = (path: string, threadId = id, conn: Connection = local) =>
    dispatch(app.ctx, conn, 'workspace.preview', { threadId, path }) as Promise<RpcResult<'workspace.preview'>>;
  return { id, app, root, dir, list, get, create };
}

test('文件视图 · Git 目录逐层展开、按文件名查找，跟踪和未忽略新文件可见且不改 git 状态', async t => {
  const f = await fixture(t);
  write(join(f.root, 'src/文件 1.ts'), 'export const n = 42;\n');
  write(join(f.root, 'node_modules/omitted/index.js'), 'skipped');
  write(join(f.root, 'build/out.txt'), 'skipped');
  write(join(f.root, '.gitignore'), 'node_modules/\nbuild/\n');
  const original = git(f.root, ['status', '--porcelain']);
  const top = await f.list();
  assert.equal(top.entries[0]!.kind, 'directory');
  assert.ok(top.entries.some(e => e.path === 'src'));
  assert.ok(!top.entries.some(e => ['build', '.git', 'node_modules'].includes(e.path)));
  assert.deepEqual((await f.list({ path: 'src' })).entries.map(e => e.path).sort(), ['src/a.js', 'src/文件 1.ts']);
  assert.deepEqual((await f.list({ query: '文件 ' })).entries, [{ kind: 'file', path: 'src/文件 1.ts' }]);
  assert.deepEqual((await f.list({ query: 'A.JS' })).entries, [{ kind: 'file', path: 'src/a.js' }]);
  assert.deepEqual(await f.get('src/文件 1.ts'), { kind: 'text', path: 'src/文件 1.ts', text: 'export const n = 42;\n',
    redacted: false, bytes: 21 });
  await assert.rejects(f.get('build/out.txt'), { code: 'not_found' });
  assert.equal(git(f.root, ['status', '--porcelain']), original);
  assert.equal(workspaceHeld(f.app.orchestrator, f.id), false);
});

test('文件视图 · 临时对话、只读设备和访客不分发项目内容，完整控制设备沿用当前工作区', async t => {
  const f = await fixture(t);
  const temporary = await f.create();
  await assert.rejects(f.list({ threadId: temporary.id }), { code: 'unsupported' });
  await assert.rejects(f.get('README.md', temporary.id), { code: 'unsupported' });
  const controller: Connection = { ...local, sessionId: 'controller', scopes: ['thread:read', 'thread:write', 'terminal:operate'] };
  for (const conn of [{ ...controller, restrictToThread: f.id }, ...controller.scopes.map(scope => ({
    ...controller, scopes: controller.scopes.filter(name => name !== scope),
  }))]) {
    await assert.rejects(f.list({}, conn), { code: 'permission_denied' });
    await assert.rejects(f.get('README.md', f.id, conn), { code: 'permission_denied' });
  }
  assert.ok((await f.list({}, controller)).entries.length);
  assert.equal((await f.get('README.md', f.id, controller)).kind, 'text');
});

test('文件视图 · 普通目录只显示常规文件，隐藏内部目录、密钥文件、符号链接和独立嵌套项目', async t => {
  const f = await fixture(t, true);
  const other = join(f.root, 'separate');
  mkdirSync(other);
  write(join(other, 'note.txt'), 'second');
  const nested = await f.create(other);
  write(join(f.root, 'docs/notes.md'), 'notes');
  write(join(f.root, '.env.local'), 'sample');
  write(join(f.root, 'server.pem'), 'sample');
  if (process.platform !== 'win32') {
    symlinkSync(other, join(f.root, 'shortcut'));
    linkSync(join(other, 'note.txt'), join(f.root, 'duplicate.txt'));
  }
  assert.deepEqual((await f.list()).entries, [{ kind: 'directory', path: 'docs' }]);
  assert.deepEqual((await f.list({ query: 'note' })).entries, [{ kind: 'file', path: 'docs/notes.md' }]);
  for (const path of ['.env.local', 'server.pem', '/docs', 'C:\\docs', '../note.txt', 'docs//notes.md', '.git/config']) {
    await assert.rejects(f.get(path), { code: 'invalid_params' });
  }
  for (const path of ['separate/note.txt', 'shortcut/note.txt', 'duplicate.txt']) {
    await assert.rejects(f.get(path), { code: 'not_found' });
  }
  await rm(join(f.root, 'duplicate.txt'), { force: true });
  assert.equal((await f.get('note.txt', nested.id)).kind, 'text');
  assert.equal((await f.get('docs/notes.md')).kind, 'text');
});

test('文件视图 · 独立工作树只读自己的版本，工作树被挪走时不回退到主项目', async t => {
  const f = await fixture(t);
  const child = await f.create(f.root, 'new');
  write(join(child.cwd, 'README.md'), 'only in the linked tree');
  const original = await f.get('README.md');
  const fork = await f.get('README.md', child.id);
  assert.ok(original.kind === 'text' && original.text === 'hello\n');
  assert.ok(fork.kind === 'text' && fork.text === 'only in the linked tree');
  renameSync(child.cwd, child.cwd + '-old');
  mkdirSync(child.cwd);
  write(join(child.cwd, 'README.md'), 'replacement');
  await assert.rejects(f.list({ threadId: child.id }), { code: 'conflict' });
  await assert.rejects(f.get('README.md', child.id), { code: 'conflict' });
  assert.equal(workspaceHeld(f.app.orchestrator, child.id), false);
});

test('文件视图 · 目录分页无重复，空文件、二进制、超限文件、可识别敏感字段按类型展示', async t => {
  const f = await fixture(t, true);
  for (let i = 0; i < 83; i++) write(join(f.root, 'notes/n' + i + '.txt'), String(i));
  const first = await f.list({ path: 'notes' });
  assert.equal(first.nextOffset, 80);
  assert.equal(first.entries[2]?.path, 'notes/n2.txt');
  const last = await f.list({ path: 'notes', offset: first.nextOffset });
  assert.equal(last.nextOffset, undefined);
  assert.equal(new Set([...first.entries, ...last.entries].map(e => e.path)).size, 83);
  writeFileSync(join(f.root, 'big.txt'), Buffer.alloc(128 * 1024 + 1, 65));
  writeFileSync(join(f.root, 'asset.bin'), Buffer.from([65, 0, 0, 32]));
  write(join(f.root, 'empty.txt'), '');
  write(join(f.root, 'min.js'), 'x'.repeat(4097));
  write(join(f.root, 'example.txt'), 'password=fixture-placeholder\nHello');
  assert.deepEqual(await f.get('asset.bin'), { kind: 'binary', bytes: 4, path: 'asset.bin' });
  assert.equal((await f.get('big.txt')).kind, 'large');
  assert.equal((await f.get('min.js')).kind, 'large');
  assert.deepEqual(await f.get('empty.txt'), { kind: 'text', bytes: 0, text: '', redacted: false, path: 'empty.txt' });
  const sample = await f.get('example.txt');
  assert.ok(sample.kind === 'text' && sample.redacted && sample.text.includes('Hello') && !sample.text.includes('fixture-placeholder'));
});

test('文件视图 · 独立临时工作目录和服务数据不进入父目录列表，普通源码可见', async t => {
  const f = await fixture(t, true);
  const sibling = join(f.root, 'temporary');
  write(join(sibling, 'example.ts'), 'other');
  write(join(f.root, 'auth', 'tokens.ts'), 'source code');
  write(join(f.root, 'auth', 'tokens.json'), 'hidden');
  await dispatch(f.app.ctx, local, 'thread.create', {
    title: '另一临时对话', cwd: sibling, driverId: 'fake', command: [process.execPath],
  });
  assert.deepEqual((await f.list()).entries, [{ kind: 'directory', path: 'auth' }]);
  assert.deepEqual((await f.list({ path: 'auth' })).entries, [{ kind: 'file', path: 'auth/tokens.ts' }]);
  await assert.rejects(f.get('temporary/example.ts'), { code: 'not_found' });
  const parent = await f.create(f.dir);
  assert.ok(!(await f.list({ threadId: parent.id })).entries.some(entry => entry.path === 'state'));
  await assert.rejects(f.get('state/example.txt', parent.id), { code: 'not_found' });
});
