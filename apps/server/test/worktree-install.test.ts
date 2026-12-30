import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type RpcResult } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { makeRepo, scratch } from '../src/workspace/test-helpers.ts';
import { runInstall, type RunInstallOptions } from '../src/workspace/worktrees.ts';
import { FakeAdapter } from './fake-adapter.ts';

const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const command = [process.execPath, '-e', "require('node:fs').appendFileSync('marker', process.argv[1])", '安装 & 空 格'];
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
delete process.env.SHELL;

async function fixture(t: TestContext) {
  const dir = scratch('install-review');
  const cwd = makeRepo(dir.dir, '项目');
  const adapter = new FakeAdapter();
  const app = createApp({ dataDir: join(dir.dir, 'db'), idleReclaim: false, adapters: new Map([['fake', adapter]]) });
  t.after(async () => { try { await app.close(); } finally { dir.cleanup(); } });
  const db = app.orchestrator.store.db;
  const ws = app.orchestrator.modules.workspace;
  const call = (method: string, input: unknown, connection: Connection = local) => dispatch(app.ctx, connection, method, input);
  const config = (value: unknown) => writeFileSync(join(cwd, 'marina.json'), JSON.stringify(value));
  config({ install: command });
  const create = async () => (await call('thread.create', { cwd, projectRoot: cwd, driverId: 'fake', command: [process.execPath],
    title: '安装测试', worktree: 'new' }) as RpcResult<'thread.create'>).thread;
  const thread = await create();
  const threadId = thread.id;
  const tree = ws.getWorktree(threadId);
  assert.ok(tree);
  const marker = join(tree.path, 'marker');
  const info = async () => await call('workspace.installInfo', { threadId }) as RpcResult<'workspace.installInfo'>;
  const approval = (version: string) => ({ threadId, kind: 'install', command, projectRoot: tree.projectRoot, expectedVersion: version });
  const approve = async () => call('project.approveCommand', approval((await info()).version));
  const revoke = async () => call('workspace.revokeInstall', { threadId, command, expectedVersion: (await info()).version });
  const run = (options: RunInstallOptions = {}) => runInstall(db, threadId, options);
  return { adapter, tree, marker, info, approval, approve, revoke, config, run, ws, db, call, threadId, create };
}

it('FR-WS-08 允许核对、取消和单独撤回项目安装批准，批准本身不执行命令', async t => {
  const f = await fixture(t);
  const first = await f.info();
  assert.deepEqual(first.command, command);
  assert.equal(first.state, 'pending-approval');
  assert.equal(first.approved, false);
  assert.equal(first.cwd, f.tree.path);
  const verify = { projectRoot: first.projectRoot, kind: 'verify' as const, command };
  const other = { projectRoot: first.projectRoot, kind: 'install' as const, command: [process.execPath, '--version'] };
  f.ws.approveCommand(verify);
  f.ws.approveCommand(other);
  await f.approve();
  const approved = await f.info();
  assert.equal(approved.state, 'pending');
  assert.equal(approved.approved, true);
  assert.notEqual(approved.version, first.version);
  assert.equal(existsSync(f.marker), false);
  assert.equal(f.adapter.sessions.length, 0);
  await assert.rejects(f.call('project.approveCommand', f.approval(first.version)), { code: 'conflict' });
  await assert.rejects(f.call('workspace.revokeInstall', { ...f.approval(approved.version), command: other.command }), { code: 'conflict' });
  await f.revoke();
  assert.equal(f.ws.commandApproval(verify).approved, true);
  assert.equal(f.ws.commandApproval(other).approved, true);
  assert.equal((await f.info()).approved, false);
  assert.equal((await f.run()).ok, false);
  assert.equal(existsSync(f.marker), false);
  await f.approve();
  assert.equal((await f.run()).ok, true);
  assert.equal(readFileSync(f.marker, 'utf8'), command[3]);
  assert.equal((await f.info()).state, 'done');
  await f.revoke();
  assert.equal((await f.info()).state, 'done');
  assert.equal(f.ws.isReady(f.threadId), true);
  assert.equal(f.ws.getWorktree((await f.create()).id)?.installStatus, 'pending-approval');
});

it('FR-WS-08 本机限定，配对、访客和只读连接不能变更批准，远程不返回安装参数', async t => {
  const f = await fixture(t);
  const input = f.approval((await f.info()).version);
  for (const extra of [{ sessionId: 'paired' }, { restrictToThread: f.threadId }, { transport: {
    facts: { loopback: true, tls: true }, source: 'fixture',
  } }]) {
    const conn = { ...local, ...extra };
    await assert.rejects(f.call('workspace.installInfo', { threadId: f.threadId }, conn), { code: 'permission_denied' });
    await assert.rejects(f.call('project.approveCommand', input, conn), { code: 'permission_denied' });
    await assert.rejects(f.call('workspace.revokeInstall', input, conn), { code: 'permission_denied' });
  }
  const reader: Connection = { ...local, scopes: ['thread:read'] };
  await assert.rejects(f.call('project.approveCommand', input, reader), { code: 'permission_denied' });
  await assert.rejects(f.call('workspace.revokeInstall', input, reader), { code: 'permission_denied' });
  assert.equal((await f.info()).approved, false);
});

it('FR-WS-08 核对期间项目、配置、参数边界或工作树改变，过期批准不生效', async t => {
  const f = await fixture(t);
  const input = f.approval((await f.info()).version);
  const refuse = async (patch = {}) => assert.rejects(f.call('project.approveCommand', { ...input, ...patch }), { code: 'conflict' });
  await refuse({ projectRoot: f.tree.path });
  await refuse({ command: [...command.slice(0, 3), '安装', '& 空 格'] });
  await refuse({ threadId: (await f.create()).id });
  f.config({ install: command, verify: ['echo', 'updated'] });
  await refuse();
  f.config({ install: ['echo', 'changed'] });
  await refuse();
  f.config({ install: 'invalid' });
  assert.equal((await f.info()).problem, 'config');
  await refuse();
  f.config({ install: command });
  await f.call('thread.archive', { threadId: f.threadId, archived: true, keepWorktree: true });
  await refuse();
  assert.equal(f.ws.listApprovals(f.tree.projectRoot).length, 0);
});

it('FR-WS-11 查找程序的过程中修改配置或撤回批准均不会执行，之后可以显式重试', async t => {
  const f = await fixture(t);
  await f.approve();
  const changed = await f.run({ resolveProgram: async program => {
    f.config({ install: [process.execPath, '--version'] });
    return program;
  } });
  assert.equal(!changed.ok && changed.code, 'config-invalid');
  assert.equal(existsSync(f.marker), false);
  f.config({ install: command });
  const revoked = await f.run({ resolveProgram: async program => {
    await f.revoke();
    return program;
  } });
  assert.equal(!revoked.ok && revoked.code, 'not-approved');
  assert.equal(existsSync(f.marker), false);
  await f.approve();
  assert.equal((await f.run()).ok, true);
  assert.equal(readFileSync(f.marker, 'utf8'), command[3]);
});

it('FR-WS-11 安装独占工作树，查找和启动错误释放状态，重复请求只执行一次', async t => {
  const f = await fixture(t);
  await f.approve();
  for (const options of [
    { resolveProgram: async () => { throw new Error('路径暂不可用'); } },
    { spawn: () => { throw new Error('暂不能运行'); } },
  ]) {
    const result = await f.run(options);
    assert.equal(!result.ok && result.code, 'spawn-failed');
    assert.equal((await f.info()).state, 'failed');
    assert.equal(existsSync(f.marker), false);
  }
  const one = await f.run({ resolveProgram: async program => {
    assert.equal((await f.info()).state, 'running');
    const second = await f.run();
    assert.equal(!second.ok && second.code, 'already-running');
    return program;
  } });
  assert.equal(one.ok, true);
  const retry = await f.run();
  assert.ok(retry.ok && retry.skipped);
  assert.equal(readFileSync(f.marker, 'utf8'), command[3]);
});

it('FR-WS-11 程序路径解析期间换掉工作树目录，安装不在新目录中运行', async t => {
  const f = await fixture(t);
  await f.approve();
  const result = await f.run({ resolveProgram: async program => {
    renameSync(f.tree.path, f.tree.path + '-original');
    mkdirSync(f.tree.path);
    return program;
  } });
  assert.equal(!result.ok && result.code, 'config-invalid');
  assert.equal((await f.info()).problem, 'directory');
  assert.equal(existsSync(f.marker), false);
  assert.equal(f.ws.isReady(f.threadId), false);
});

it('FR-WS-11 关闭时不等待程序查找，迟到的查询结果不能执行安装', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await f.approve();
  let finishLookup!: (path: string) => void;
  const lookup = new Promise<string>(resolve => { finishLookup = resolve; });
  const stop = new AbortController();
  const running = f.run({ signal: stop.signal, resolveProgram: () => lookup });
  assert.equal((await f.info()).state, 'running');
  stop.abort();
  const result = await running;
  assert.equal(!result.ok && result.code, 'interrupted');
  finishLookup(process.execPath);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.info()).problem, 'interrupted');
  assert.equal(existsSync(f.marker), false);
  assert.equal((await f.run()).ok, true);
  assert.equal(readFileSync(f.marker, 'utf8'), command[3]);
});

it('FR-WS-11 无法记录安装进程时结束自己启动的子进程，释放安装状态', async t => {
  const f = await fixture(t);
  await f.approve();
  f.db.raw.exec(`CREATE TEMP TRIGGER reject_pid BEFORE UPDATE OF install_child_pid ON worktrees
    WHEN NEW.install_child_pid IS NOT NULL BEGIN SELECT RAISE(ABORT, '安装记录写入失败'); END`);
  let closed = false;
  const result = await f.run({ spawn: (_command, cwd) => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { if (!closed) child.kill('SIGKILL'); });
    child.once('close', () => { closed = true; });
    return child;
  }, timeoutMs: 5000 });
  assert.equal(!result.ok && result.code, 'spawn-failed');
  assert.equal(closed, true);
  assert.equal((await f.info()).state, 'failed');
  assert.equal(f.ws.isReady(f.threadId), false);
  f.db.raw.exec('DROP TRIGGER reject_pid');
  assert.equal((await f.run()).ok, true);
  assert.equal(readFileSync(f.marker, 'utf8'), command[3]);
});
