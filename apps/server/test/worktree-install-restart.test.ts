import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type RpcResult } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { makeRepo, scratch } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';

const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
delete process.env.SHELL;

async function fixture(t: TestContext, script: string) {
  const dir = scratch('install-host');
  const cwd = makeRepo(dir.dir);
  const command = [process.execPath, '-e', script];
  writeFileSync(join(cwd, 'marina.json'), JSON.stringify({ install: command }));
  const adapter = new FakeAdapter();
  const boot = () => createApp({ dataDir: join(dir.dir, 'db'), idleReclaim: false, adapters: new Map([['fake', adapter]]) });
  let app = boot();
  t.after(async () => { try { await app.close(); } finally { dir.cleanup(); } });
  const call = (method: string, value: unknown) => dispatch(app.ctx, local, method, value);
  const { thread } = await call('thread.create', { cwd, projectRoot: cwd, driverId: 'fake', command: [process.execPath],
    title: '重启后的安装', worktree: 'new' }) as RpcResult<'thread.create'>;
  const threadId = thread.id;
  const ws = () => app.orchestrator.modules.workspace;
  const db = () => app.orchestrator.store.db.raw;
  const restart = async () => { await app.close(); app = boot(); };
  const info = async () => await call('workspace.installInfo', { threadId }) as RpcResult<'workspace.installInfo'>;
  const send = async (text: string) => call('thread.send', { threadId, clientMessageId: text, text });
  const file = (name: string) => join(thread.cwd, name);
  await call('project.approveCommand', { projectRoot: cwd, command, kind: 'install' });
  return { adapter, ws, db, info, send, file, restart, threadId };
}

it('安装中断后重启不会一直显示正在安装，也不会自行启动智能体或重放命令', async t => {
  const f = await fixture(t, "require('node:fs').writeFileSync('started', 'ok')");
  // 旧版安装过程中主机退出，留下未完成的状态。
  f.db().prepare("UPDATE worktrees SET install_status = 'running' WHERE thread_id = ?").run(f.threadId);
  await f.restart();
  const info = await f.info();
  assert.equal(info.state, 'failed');
  assert.equal(info.problem, 'interrupted');
  assert.equal(f.ws().isReady(f.threadId), false);
  assert.equal(f.adapter.sessions.length, 0);
  assert.equal(existsSync(f.file('started')), false);
  await f.send('由人重新发送');
  await waitFor(() => f.adapter.sessions.length === 1, '用户重新发送后才启动智能体');
  assert.deepEqual(f.adapter.sessions[0]?.received, ['write:由人重新发送']);
  assert.equal(readFileSync(f.file('started'), 'utf8'), 'ok');
});

it('关闭服务结束自己启动的安装，下一次启动不重放，确认后才可再次运行', async t => {
  const f = await fixture(t, [
    "const fs = require('node:fs')",
    "if (!fs.existsSync('started')) { fs.writeFileSync('started', '1'); setTimeout(() => fs.writeFileSync('unwanted', '1'), 15000) }",
    "else { fs.appendFileSync('started', '2') }",
  ].join('\n'));
  await f.send('停机之前');
  await waitFor(() => existsSync(f.file('started')), '安装子进程已经开始');
  assert.equal((await f.info()).state, 'running');
  await f.restart();
  assert.equal((await f.info()).problem, 'interrupted');
  assert.equal(f.adapter.sessions.length, 0);
  assert.equal(readFileSync(f.file('started'), 'utf8'), '1');
  await f.send('停机之后');
  await waitFor(() => f.adapter.sessions.length === 1, '安装重试完成');
  assert.equal(readFileSync(f.file('started'), 'utf8'), '12');
  assert.equal(existsSync(f.file('unwanted')), false);
  assert.deepEqual(f.adapter.sessions[0]?.received, ['write:停机之后']);
});

it('FR-WS-11 重启时仍有旧安装进程则保留运行状态，退出后才要求人工重试', async t => {
  const f = await fixture(t, "require('node:fs').writeFileSync('started', 'ok')");
  f.db().prepare("UPDATE worktrees SET install_status = 'running', install_child_pid = ? WHERE thread_id = ?")
    .run(process.pid, f.threadId);
  await f.restart();
  assert.equal((await f.info()).state, 'running');
  f.ws().installations.recover();
  assert.equal((await f.info()).state, 'running');
  assert.equal(f.ws().isReady(f.threadId), false);
  f.db().prepare("UPDATE worktrees SET install_child_pid = NULL WHERE thread_id = ?").run(f.threadId);
  f.ws().installations.recover();
  assert.equal((await f.info()).problem, 'interrupted');
  assert.equal(f.adapter.sessions.length, 0);
  assert.equal(existsSync(f.file('started')), false);
});
