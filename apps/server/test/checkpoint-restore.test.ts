import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { holdWorkspace } from '../src/workspace/usage.ts';
import { git, write } from '../src/workspace/test-helpers.ts';
import { restoreFixture } from './restore-fixture.ts';

const conflict = { code: 'conflict' };
const unsupported = { code: 'unsupported' };

it('FR-WS-06 独立工作树恢复三个文件，保留两轮历史，重启续接分支，回滚备份复原对话与文件', async t => {
  const f = await restoreFixture(t, { worktree: true });
  const { threadId, cwd, repo } = f;
  await f.turn();
  const first = f.files();
  await f.turn();
  const second = f.files();
  const before = await f.list();
  assert.ok(before[0]?.restoreVersion && before[1]?.restoreVersion);
  assert.doesNotMatch(JSON.stringify(before), /native-session|native-turn/);
  const command = { ...await f.request(), commandId: 'restore-1' };
  const receipt = await f.call('checkpoint.revert', command);
  assert.equal(receipt.accepted, true);
  assert.equal(f.session().alive, false);
  assert.deepEqual(f.files(), first);
  assert.equal(f.spec().resumeSessionId, 'fork-1');
  assert.equal(f.forks[0]?.resumeSessionId, 'native-session');
  assert.equal(f.forks[0]?.providerTurnId, 'native-turn-1');
  assert.equal(f.forks[0]?.cwd, cwd);
  assert.equal(f.forks[0]?.mode, 'supervised');
  assert.equal(f.events().filter(event => event.type === 'turn.end').length, 2);
  assert.deepEqual(f.events().filter(event => event.type === 'checkpoint.reverted'), [
    { type: 'checkpoint.reverted', checkpointId: '1', backupId: '3', turnId: '1' },
  ]);
  assert.doesNotMatch(JSON.stringify(f.events()), /native-session|native-turn|fork-1/);
  await assert.rejects(f.call('thread.retry', { threadId }), { code: 'not_found' });
  await f.restart();
  assert.deepEqual(await f.call('checkpoint.revert', command), receipt);
  assert.equal(f.forks.length, 1);
  assert.deepEqual(f.files(), first);
  await f.turn();
  assert.equal(f.session().input.resumeSessionId, 'fork-1');
  assert.equal(f.session().input.requiredTurnId, 'native-turn-1');
  await f.restart();
  await f.turn();
  assert.equal(f.session().input.requiredTurnId, 'native-turn-3');
  await f.call('checkpoint.revert', await f.request('3'));
  assert.equal(f.spec().resumeSessionId, 'fork-2');
  assert.equal(f.forks[1]?.resumeSessionId, 'native-session');
  assert.equal(f.forks[1]?.providerTurnId, 'native-turn-2');
  assert.deepEqual(f.files(), second);
  assert.equal(git(cwd, ['rev-parse', 'HEAD']), f.head);
  assert.equal(git(repo, ['rev-parse', 'HEAD']), f.head);
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'hello\n');
  assert.equal(git(repo, ['status', '--porcelain']).trim(), '');
});

it('FR-WS-06 旧检查点和未确认的回合无法回滚。共享目录需明确确认，版本与目录变更立即失效', async t => {
  const f = await restoreFixture(t);
  await f.turn(null);
  await f.turn();
  const view = await f.list();
  assert.equal(view[0]?.restoreBlock, 'unbound');
  assert.equal(view[0]?.restoreVersion, undefined);
  await assert.rejects(f.call('checkpoint.revert', await f.request()), unsupported);
  const request = await f.request('2');
  const conn = { catchUp() {}, follow() {}, unfollow: () => true };
  await assert.rejects(f.call('checkpoint.revert', request, {
    ...conn, scopes: ['thread:read', 'thread:write'],
  }), { code: 'permission_denied' });
  await assert.rejects(f.call('checkpoint.revert', request, {
    ...conn, scopes: ['thread:read', 'thread:write', 'terminal:operate'], restrictToThread: '另一线程',
  }), { code: 'unauthorized' });
  await assert.rejects(f.call('checkpoint.revert', { ...request, allowShared: false }), { code: 'confirmation_required' });
  await assert.rejects(f.call('checkpoint.revert', { ...request, expectedVersion: undefined }), conflict);
  await assert.rejects(f.call('checkpoint.revert', { ...request, checkpointId: '02' }), { code: 'invalid_params' });
  await assert.rejects(f.call('checkpoint.revert', { ...request, checkpointId: '4' }), { code: 'not_found' });
  write(join(f.cwd, 'src/a.js'), '外部修改');
  await assert.rejects(f.call('checkpoint.revert', request), conflict);
  assert.equal(f.files()[0], '外部修改');
  assert.equal(f.forks.length, 0);
  assert.equal(f.session().alive, true);
  const lock = join(f.cwd, '.git', 'index.lock');
  write(lock, '');
  assert.equal((await f.list())[1]?.restoreBlock, 'workspace');
  unlinkSync(lock);
  const held = holdWorkspace(f.app.orchestrator, f.threadId);
  try { assert.equal((await f.list())[1]?.restoreBlock, 'busy'); } finally { held(); }
  assert.ok((await f.list())[1]?.restoreVersion);
});

it('FR-WS-06 提供方拒绝、给回原会话、答错回合或核对时本地文件改变，不修改文件也不终止原会话', async t => {
  const f = await restoreFixture(t);
  await f.turn();
  await f.turn();
  const original = f.files();
  const command = await f.request();
  f.setFork(async () => { throw new Error('不能转给客户端的原始错误'); });
  await assert.rejects(f.call('checkpoint.revert', command), (e: Error & { code: string }) =>
    e.code === 'unsupported' && !e.message.includes('原始错误'));
  f.setFork(async p => ({ sessionId: p.resumeSessionId, providerTurnId: p.providerTurnId }));
  await assert.rejects(f.call('checkpoint.revert', command), conflict);
  f.setFork(async () => ({ sessionId: 'wrong', providerTurnId: 'wrong' }));
  await assert.rejects(f.call('checkpoint.revert', command), conflict);
  assert.deepEqual(f.files(), original);
  f.setFork(async p => {
    write(join(f.cwd, 'src/a.js'), '外部键入');
    return { sessionId: 'unused', providerTurnId: p.providerTurnId };
  });
  await assert.rejects(f.call('checkpoint.revert', command), conflict);
  assert.equal(f.files()[0], '外部键入');
  assert.equal(f.session().alive, true);
  assert.equal(f.spec().resumeSessionId, 'native-session');
  assert.equal((await f.list()).length, 2);
  assert.equal(f.events().filter(e => e.type === 'checkpoint.reverted').length, 0);
});

it('FR-WS-06 并发的同一请求只准备一次，不允许新回合、归档或另一次回滚越过正在核对的请求', async t => {
  const f = await restoreFixture(t);
  await f.turn();
  await f.turn();
  const { threadId } = f;
  const command = { ...await f.request(), commandId: 'first' };
  let unlock!: () => void;
  const locked = new Promise<void>(resolve => { unlock = resolve; });
  f.setFork(async p => { await locked; return { sessionId: 'new-branch', providerTurnId: p.providerTurnId }; });
  const a = f.call('checkpoint.revert', command);
  const b = f.call('checkpoint.revert', command);
  try {
    assert.equal(f.forks.length, 1);
    await assert.rejects(f.call('thread.send', { threadId, text: '不应发出' }), conflict);
    await assert.rejects(f.call('thread.archive', { threadId }), conflict);
    await assert.rejects(f.call('checkpoint.revert', { ...command, commandId: 'other' }), conflict);
    await assert.rejects(f.call('checkpoint.revert', { ...command, expectedVersion: '0'.repeat(64) }), conflict);
    await assert.rejects(f.call('checkpoint.revert', { ...command, checkpointId: '2' }), conflict);
    await assert.rejects(f.call('checkpoint.revert', { ...command, allowShared: false }), conflict);
    assert.equal((await f.list())[0]?.restoreBlock, 'busy');
  } finally { unlock(); }
  const receipt = await a;
  assert.deepEqual(receipt, await b);
  assert.deepEqual(await f.call('checkpoint.revert',command), receipt);
  assert.equal(f.events().filter(e => e.type === 'checkpoint.reverted').length,1);
  assert.equal(f.forks.length, 1);
  assert.equal(f.spec().resumeSessionId, 'new-branch');
  assert.equal((await f.list()).length, 3);
});

it('FR-WS-06 补存和重启保留对应的原生回合，不能把补存当成新回合', async t => {
  const f = await restoreFixture(t);
  const lock = join(f.cwd, '.git/refs/marina/checkpoints', f.threadId, '1.lock');
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, '');
  await f.turn();
  await assert.rejects(f.call('checkpoint.revert', { threadId: f.threadId, checkpointId: '1' }), conflict);
  unlinkSync(lock);
  await f.restart();
  await f.call('checkpoint.retry', { threadId: f.threadId, turnId: '1' });
  await f.turn();
  await f.call('checkpoint.revert', await f.request());
  assert.equal(f.forks[0]?.providerTurnId, 'native-turn-1');
  assert.equal(f.files()[0], '第1版');
});

it('FR-WS-06 主机在核对期间关闭，不把迟到的分叉结果当成恢复成功', async t => {
  const f = await restoreFixture(t);
  await f.turn();
  await f.turn();
  const original = f.files();
  f.setFork(async p => {
    await new Promise<void>(resolve => p.signal.addEventListener('abort', () => resolve(), { once: true }));
    return { sessionId: 'aborted', providerTurnId: p.providerTurnId };
  });
  const pending = f.call('checkpoint.revert', await f.request());
  const rejected = assert.rejects(pending, conflict);
  await f.restart();
  await rejected;
  assert.equal(f.spec().resumeSessionId, 'native-session');
  assert.deepEqual(f.files(), original);
  assert.equal((await f.list()).length, 2);
});

it('FR-WS-06 已核准文件但会话登记失败，重启时只补记回执，不重放 Git 或分叉', async t => {
  const f = await restoreFixture(t);
  await f.turn();
  const target = f.files();
  await f.turn();
  const request = { ...await f.request(), commandId: 'restore-with-failed-receipt' };
  const db = f.app.orchestrator.store.db.raw;
  db.exec("CREATE TRIGGER fail_session BEFORE UPDATE OF resume_session_id ON threads BEGIN SELECT RAISE(ABORT,'test'); END");
  await assert.rejects(f.call('checkpoint.revert', request), conflict);
  assert.deepEqual(f.files(), target);
  assert.equal(f.spec().resumeSessionId, 'native-session');
  assert.equal(f.forks.length, 1);
  const state = await f.call('checkpoint.list', { threadId: f.threadId });
  assert.deepEqual(state.interrupted, { checkpointId: '1', backupId: '3' });
  await assert.rejects(f.call('thread.send', { threadId: f.threadId, text: '不应发送' }), conflict);
  db.exec('DROP TRIGGER fail_session');
  await f.restart();
  assert.deepEqual(f.files(), target);
  assert.equal(f.spec().resumeSessionId, 'fork-1');
  assert.equal((await f.call('checkpoint.revert', request)).accepted, true);
  assert.equal((await f.list()).length, 3);
  assert.equal(f.forks.length, 1);
  assert.equal(f.events().filter(e => e.type === 'checkpoint.reverted').length, 1);
  assert.equal((await f.call('checkpoint.list', { threadId: f.threadId })).interrupted, undefined);
});

it('FR-WS-06 文件切换中断或登记前工作树已变，重启保留现场，用户可以选择原备份', async t => {
  const f = await restoreFixture(t);
  await f.turn();
  await f.turn();
  const backup = f.files();
  const request = { ...await f.request(), commandId: 'interrupted' };
  const db = f.app.orchestrator.store.db.raw;
  db.exec("CREATE TRIGGER fail_switch BEFORE UPDATE OF rolled_back_at ON checkpoints BEGIN SELECT RAISE(ABORT,'test'); END");
  await assert.rejects(f.call('checkpoint.revert', request), conflict);
  db.exec('DROP TRIGGER fail_switch');
  write(join(f.cwd, 'src/a.js'), '恢复前手工修改');
  await f.restart();
  assert.equal(f.spec().resumeSessionId, 'native-session');
  assert.equal(f.files()[0], '恢复前手工修改');
  assert.equal(f.app.orchestrator.getThread(f.threadId)?.statusReason, 'checkpoint:interrupted');
  await assert.rejects(f.call('checkpoint.revert', request), conflict);
  await assert.rejects(f.call('thread.retry', { threadId: f.threadId }), conflict);
  assert.equal(f.forks.length, 1);
  const info = await f.call('checkpoint.list', { threadId: f.threadId });
  assert.equal(info.interrupted?.backupId, '3');
  await f.call('checkpoint.revert', await f.request('3'));
  assert.deepEqual(f.files(), backup);
  assert.equal(f.spec().resumeSessionId, 'fork-2');
  assert.equal(f.forks[1]?.providerTurnId, 'native-turn-2');
  assert.equal((await f.list()).find(c => c.id === '4')?.restoreBlock, 'unbound', '不为中断时的工作树猜测会话位置');
});

it('FR-WS-06 回到相同文件内容时，也不能沿用原会话的通过结论', async t => {
  const f = await restoreFixture(t);
  await f.turn();
  const db = f.app.orchestrator.store.db.raw;
  db.prepare('INSERT INTO verification_results(thread_id,result) VALUES (?,?)')
    .run(f.threadId, JSON.stringify({ status: 'passed', checks: [], binding: 'old', expiredAt: null }));
  await f.call('checkpoint.revert', await f.request());
  const result = JSON.parse(String(db.prepare('SELECT result FROM verification_results WHERE thread_id=?').get(f.threadId)?.result));
  assert.equal(result.status, 'expired');
  assert.ok(result.expiredAt > 0);
});
