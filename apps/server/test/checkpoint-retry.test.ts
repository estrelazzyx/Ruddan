import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type RpcResult } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { git, makeRepo, scratch, write } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';

const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
delete process.env.SHELL;

async function setup(t: TestContext, queue = false) {
  const dir = scratch('checkpoint-retry');
  const cwd = makeRepo(dir.dir, '回合');
  const adapter = new FakeAdapter();
  const boot = () => createApp({ dataDir: join(dir.dir, 'db'), idleReclaim: false, adapters: new Map([['fake', adapter]]) });
  let app = boot();
  t.after(async () => { try { await app.close(); } finally { dir.cleanup(); } });
  const call = (method: string, value: unknown, conn = local) => dispatch(app.ctx, conn, method, value);
  const { thread } = await call('thread.create', { cwd, projectRoot: cwd, driverId: 'fake', command: [process.execPath],
    title: '检查点失败后恢复', worktree: 'new' }) as RpcResult<'thread.create'>;
  const threadId = thread.id;
  const here = thread.cwd;
  const core = () => app.orchestrator;
  const state = () => core().getThread(threadId);
  const events = () => core().readEvents(threadId, 1, 500).map(event => event.payload);
  const followUps = () => core().modules.threads.queue;
  const info = async () => await call('checkpoint.list', { threadId }) as RpcResult<'checkpoint.list'>;
  const restart = async () => { await app.close(); app = boot(); };
  const retry = (patch = {}, conn = local) => call('checkpoint.retry', { threadId, turnId: '1', ...patch }, conn);
  await call('thread.send', { threadId, clientMessageId: 'first', text: 'hang' });
  await waitFor(() => adapter.sessions[0]?.received.length === 1, '开始回合');
  if (queue) await call('thread.send', { threadId, clientMessageId: 'queued', text: '下一轮', followUp: 'queue' });
  const head = git(here, ['rev-parse', 'HEAD']);
  for (const name of ['one.txt', '二.txt', 'files/3.md']) write(join(here, name), name + '\n');
  const lock = join(cwd, '.git/refs/marina/checkpoints', threadId, '1.lock');
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, '只锁定临时仓库的目标引用');
  const finish = () => adapter.sessions[0]!.finishTurn();
  const unlock = () => unlinkSync(lock);
  return { adapter, threadId, here, head, core, state, events, followUps, info, restart, retry, call, finish, unlock, lock, cwd };
}

it('FR-WS-07 写入引用失败时保持追问排队，不标为就绪，不重复执行原任务', async t => {
  const f = await setup(t, true);
  f.finish();
  assert.equal(f.state()?.statusReason, 'checkpoint-failed');
  assert.equal(f.state()?.status, 'failed');
  assert.equal(f.followUps().held(f.threadId), true);
  assert.deepEqual(f.followUps().pending(f.threadId).map(m => m.text), ['下一轮']);
  assert.deepEqual(f.adapter.sessions[0]?.received, ['write:hang']);
  assert.equal(f.events().filter(e => e.type === 'turn.end').length, 0);
  assert.equal((await f.info()).checkpoints.length, 0);
  const inbox = await f.call('inbox.list', {}) as RpcResult<'inbox.list'>;
  assert.deepEqual(inbox.items.map(x => x.kind), ['failed']);
  for (const [method, extra] of [
    ['thread.retry', {}], ['thread.send', { text: '不能越过闸门' }], ['checkpoint.revert', { checkpointId: '1' }],
  ] as const) {
    await assert.rejects(f.call(method, { threadId: f.threadId, ...extra }), { code: 'conflict' });
  }
  await assert.rejects(f.retry(), { code: 'conflict' });
  assert.equal(existsSync(f.lock), true);
  assert.equal(f.followUps().held(f.threadId), true);
  f.unlock();
  await f.retry({ commandId: 'save-again' });
  await f.retry({ commandId: 'save-again' });
  await waitFor(() => f.adapter.sessions[0]?.received.length === 2, '保存之后继续送出排队消息');
  assert.deepEqual(f.adapter.sessions[0]?.received, ['write:hang', 'write:下一轮']);
  assert.equal(f.followUps().held(f.threadId), false);
  assert.equal(f.followUps().pending(f.threadId).length, 0);
  const saved = f.events().findIndex(e => e.type === 'checkpoint.saved' && e.turnId === '1');
  const finished = f.events().findIndex(e => e.type === 'turn.end' && e.turnId === '1');
  const second = f.events().findIndex(e => e.type === 'turn.started' && e.turnId === '2');
  assert.ok(saved > 0 && saved < finished && finished < second);
  assert.equal(f.events().filter(e => e.type === 'turn.end' && e.turnId === '1').length, 1);
  assert.equal(git(f.here, ['rev-parse', 'HEAD']), f.head);
  assert.equal(readFileSync(join(f.here, 'files/3.md'), 'utf8'), 'files/3.md\n');
});

it('FR-WS-07 重启、重复回合结束和旧确认不会放行。补存不重发，回合与变更数可追溯', async t => {
  const f = await setup(t);
  f.finish();
  const pending = (await f.info()).pending;
  assert.equal(pending?.turnId, '1');
  f.unlock();
  f.finish();
  assert.deepEqual((await f.info()).pending, pending);
  assert.equal(f.events().filter(e => e.type === 'checkpoint.saved').length, 0);
  await f.restart();
  assert.deepEqual((await f.info()).pending, pending);
  assert.ok(f.followUps().held(f.threadId));
  assert.equal(f.state()?.statusReason, 'checkpoint-failed');
  await assert.rejects(f.retry({ turnId: '2' }), { code: 'conflict' });
  await assert.rejects(f.retry({ turnId: 'invalid' }), { code: 'invalid_params' });
  await assert.rejects(f.retry({}, { ...local, scopes: ['thread:read', 'thread:write'] }), { code: 'permission_denied' });
  await f.retry();
  await assert.rejects(f.retry(), { code: 'conflict' });
  const info = await f.info();
  assert.equal(info.pending, undefined);
  assert.equal(info.checkpoints.length, 1);
  assert.equal(info.checkpoints[0]?.turnId, '1');
  assert.equal(info.checkpoints[0]?.filesChanged, 3);
  assert.equal(f.state()?.statusReason, 'turn:completed');
  assert.equal(f.adapter.sessions.length, 1);
  assert.deepEqual(f.adapter.sessions[0]?.received, ['write:hang']);
  assert.equal(git(f.here, ['rev-parse', 'HEAD']), f.head);
});

it('FR-WS-05、06 三个文件保存在隐藏引用，驱动未声明能力时拒绝回滚，独立恢复保留备份', async t => {
  const f = await setup(t);
  f.unlock();
  f.finish();
  f.adapter.sessions[0]!.exit(0);
  const id = f.threadId;
  const checkpoint = (await f.info()).checkpoints[0];
  assert.equal(checkpoint?.turnId, '1');
  assert.equal(checkpoint?.filesChanged, 3);
  assert.ok(git(f.here, ['show-ref', '--verify', 'refs/marina/checkpoints/' + id + '/1']).trim());
  assert.equal(git(f.here, ['rev-parse', 'HEAD']), f.head);
  const names = ['one.txt', '二.txt', 'files/3.md'];
  for (const name of names) write(join(f.here, name), '之后的内容\n');
  await assert.rejects(f.call('checkpoint.revert', { threadId: id, checkpointId: '1' }), { code: 'unsupported' });
  for (const name of names) assert.equal(readFileSync(join(f.here, name), 'utf8'), '之后的内容\n');
  // 在工作区层单测已获对话回滚能力确认后的三文件恢复。上面的真实接口仍须拒绝不支持回滚的驱动。
  const result = f.core().modules.workspace.rollback(id, 1, { providerCanRollback: true, cwd: f.here });
  assert.ok(result.ok);
  assert.equal(result.backup.seq, 2);
  for (const name of names) assert.equal(readFileSync(join(f.here, name), 'utf8'), name + '\n');
  assert.equal(git(f.here, ['rev-parse', 'HEAD']), f.head);
});

it('FR-WS-07 验证命令在保存成功之前不会执行，补存后只执行一次并绑定对应检查点', async t => {
  const f = await setup(t);
  const marker = join(f.cwd, 'executions');
  const verify = [process.execPath, '-e', "require('node:fs').appendFileSync(process.argv[1], '1')", marker];
  write(join(f.here, 'marina.json'), JSON.stringify({ verify }));
  f.core().modules.workspace.approveCommand({ projectRoot: f.cwd, kind: 'verify', command: verify });
  f.finish();
  assert.equal(f.state()?.statusReason, 'checkpoint-failed');
  await assert.rejects(f.call('change.verify', { threadId: f.threadId, action: 'run', command: verify }), { code: 'conflict' });
  assert.equal(existsSync(marker), false);
  f.unlock();
  await f.retry();
  await waitFor(() => f.state()?.statusReason === 'verify:passed', '补存后完成项目验证', 15000);
  assert.equal(readFileSync(marker, 'utf8'), '1');
  const change = await f.call('change.get', { threadId: f.threadId, source: 'uncommitted' }) as RpcResult<'change.get'>;
  assert.equal(change.pkg.evidence.boundCheckpointId, '1');
});

it('FR-WS-07 原回合出错时补存后仍为失败。归档禁止补存，排队取消保留用户决定', async t => {
  const f = await setup(t, true);
  f.adapter.sessions[0]!.report({ type: 'turn.ended', reason: 'error', message: '原回合出错' });
  assert.equal(f.state()?.statusReason, 'checkpoint-failed');
  f.unlock();
  await f.call('thread.followUp.cancel', { threadId: f.threadId });
  await f.call('thread.archive', { threadId: f.threadId, archived: true, keepWorktree: true });
  await assert.rejects(f.retry(), { code: 'conflict' });
  await f.call('thread.archive', { threadId: f.threadId, archived: false });
  await f.retry();
  assert.equal(f.state()?.statusReason, 'turn:error');
  assert.equal(f.state()?.status, 'failed');
  assert.equal(f.events().filter(e => e.type === 'turn.end' && e.reason === 'error').length, 1);
  assert.equal(f.followUps().held(f.threadId), false);
  assert.deepEqual(f.adapter.sessions[0]?.received, ['write:hang']);
});

it('FR-WS-07 补存成功后重复完成不覆盖原结果，也不将事后修改算进旧回合', async t => {
  const f = await setup(t);
  f.finish();
  f.unlock();
  await f.retry();
  const before = await f.info();
  const events = f.events();
  write(join(f.here, 'later.md'), '用户在回合结束后写入');
  f.adapter.sessions[0]!.report({ type: 'turn.ended', reason: 'error', message: '迟到的重复结束' });
  assert.equal(f.state()?.statusReason, 'turn:completed');
  assert.deepEqual(await f.info(), before);
  assert.deepEqual(f.events(), events);
  assert.equal(readFileSync(join(f.here, 'later.md'), 'utf8'), '用户在回合结束后写入');
});
