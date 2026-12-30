// DP-11 FR-OPS-08。经与真实命令相同的入口访问回环服务，用临时项目观察变更。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type RpcResult } from '@marina/contracts';
import { createApp } from '../../server/src/app.ts';
import { dispatch, type Connection } from '../../server/src/rpc.ts';
import { git, makeRepo, scratch, write } from '../../server/src/workspace/test-helpers.ts';
import { FakeAdapter } from '../../server/test/fake-adapter.ts';
import { waitFor } from '../../server/test/helpers.ts';
import { run } from '../src/main.ts';

process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
delete process.env.SHELL;

async function fixture(t: TestContext, install?: string[]) {
  const dir = scratch('marina-workspace-cli');
  const cwd = makeRepo(dir.dir, '命令行项目');
  const adapter = new FakeAdapter();
  const app = createApp({ dataDir: join(dir.dir, 'db'), idleReclaim: false, adapters: new Map([['fake', adapter]]) });
  t.after(async () => { try { await app.close(); } finally { dir.cleanup(); } });
  const { url } = await app.listen(0);
  const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
  const call = (method: string, params: unknown) => dispatch(app.ctx, local, method, params);
  const configure = (command: string[]) => writeFileSync(join(cwd, 'marina.json'), JSON.stringify({ install: command }));
  if (install) configure(install);
  const { thread } = await call('thread.create', { cwd, projectRoot: cwd, driverId: 'fake', command: [process.execPath],
    title: '命令行与界面', worktree: 'new' }) as RpcResult<'thread.create'>;
  const invoke = async (args: string[]) => {
    const output: string[] = [], errors: string[] = [];
    const code = await run(args, { out: line => output.push(line), err: line => errors.push(line) },
      { MARINA_HOME: dir.dir, MARINA_URL: url, HOME: dir.dir });
    return { code, output, errors };
  };
  const receipt = async (code: number, ...args: string[]) => {
    const result = await invoke([...args, '--json']);
    assert.equal(result.code, code, [...result.errors, ...result.output].join('\n'));
    assert.equal(result.output.length, 1);
    assert.deepEqual(result.errors, []);
    const row = JSON.parse(result.output[0]!);
    assert.equal(row.ok, code === 0);
    assert.equal(row.command, args.slice(0, 2).join(' '));
    assert.ok(Array.isArray(row.next));
    return row;
  };
  return { cwd, adapter, call, thread, configure, receipt, invoke };
}

it('FR-WS-07 DP-11 通过命令行核对并补存指定回合，重复回执不新增检查点或重发原任务', async t => {
  const f = await fixture(t);
  const id = f.thread.id, prefix = id.slice(0, 10);
  const head = git(f.thread.cwd, ['rev-parse', 'HEAD']);
  await f.call('thread.send', { threadId: id, clientMessageId: 'first', text: 'hang' });
  await waitFor(() => f.adapter.sessions[0]?.received.length === 1, '开始回合');
  write(join(f.thread.cwd, '补存.txt'), '保留这次更改\n');
  const lock = join(f.cwd, '.git/refs/marina/checkpoints', id, '1.lock');
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, '仅限测试临时仓库');
  f.adapter.sessions[0]!.finishTurn();
  const list = () => f.receipt(0, 'checkpoint', 'list', prefix);
  const pending = await list();
  assert.equal(pending.data.threadId, id);
  assert.equal(pending.data.pending.turnId, '1');
  assert.equal(pending.data.checkpoints.length, 0);
  assert.match(pending.next.join(' '), /--turn 1/);
  await f.receipt(2, 'checkpoint', 'retry', prefix);
  const stale = await f.receipt(1, 'checkpoint', 'retry', id, '--turn', '2');
  assert.equal(stale.error.code, 'conflict');
  assert.ok(stale.next.some((step: string) => step.includes('ruddan checkpoint list ' + id)));
  assert.equal((await list()).data.pending.turnId, '1');
  unlinkSync(lock);
  const args = ['checkpoint', 'retry', prefix, '--turn', '1', '--idempotency-key', 'recover-once'];
  const first = await f.receipt(0, ...args);
  assert.equal(first.data.commandId, 'recover-once');
  assert.deepEqual((await f.receipt(0, ...args)).data, first.data);
  const after = (await list()).data;
  assert.equal(after.pending, undefined);
  assert.equal(after.checkpoints.length, 1);
  assert.equal(after.checkpoints[0].filesChanged, 1);
  assert.equal(git(f.thread.cwd, ['rev-parse', 'HEAD']), head);
  assert.deepEqual(f.adapter.sessions[0]?.received, ['write:hang']);
});

it('FR-WS-08 DP-11 安装参数精确显示，按查看时的版本批准和撤销，配置变化后旧决定不生效', async t => {
  const command = [process.execPath, '-e', "require('fs').writeFileSync('marker', 'ran')", 'A & 中文 参数'];
  const f = await fixture(t, command);
  const id = f.thread.id;
  const info = async () => (await f.receipt(0, 'workspace', 'install-info', id)).data;
  const original = await info();
  assert.deepEqual(original.command, command);
  assert.equal(original.approved, false);
  const printable = await f.invoke(['workspace', 'install-info', id]);
  assert.ok(printable.output.some(line => line.includes(JSON.stringify(command))));
  const approve = ['workspace', 'approve-install', id];
  const revoke = ['workspace', 'revoke-install', id];
  await f.receipt(2, ...approve);
  await f.receipt(2, ...revoke);
  await f.receipt(0, ...approve, '--expected-version', original.version);
  const approved = await info();
  assert.equal(approved.approved, true);
  assert.notEqual(approved.version, original.version);
  assert.equal((await f.receipt(1, ...revoke, '--expected-version', original.version)).error.code, 'conflict');
  f.configure([...command, 'other']);
  assert.equal((await f.receipt(1, ...revoke, '--expected-version', approved.version)).error.code, 'conflict');
  assert.equal((await f.receipt(1, ...approve, '--expected-version', original.version)).error.code, 'conflict');
  f.configure(command);
  const current = await info();
  assert.equal(current.approved, true);
  await f.receipt(0, ...revoke, '--expected-version', current.version);
  assert.equal((await info()).approved, false);
  assert.equal(existsSync(join(f.thread.cwd, 'marker')), false);
  assert.equal(f.adapter.sessions.length, 0);
  for (const args of [['workspace', 'install-info', id], [...approve, '--expected-version', original.version],
    [...revoke, '--expected-version', current.version]]) {
    const remote = await f.receipt(1, ...args, '--url', 'wss://unavailable.example.org/rpc');
    assert.equal(remote.error.code, 'permission_denied');
  }
});

it('FR-ORG-04 DP-11 命令行与对话页共用看板，前缀、版本和重复回执均经真实连接核对', async t=>{
  const f=await fixture(t);
  const first=(await f.receipt(0,'thread','board')).data;
  const id=f.thread.id;
  assert.equal(first.cards[0].title,'命令行与界面');
  assert.equal(first.cards[0].lane,'todo');
  const base=['thread','move',id.slice(0,10)];
  const command=[...base,'doing','--expected-version',first.version,'--idempotency-key','board-cli-1'];
  const result=await f.receipt(0,...command);
  assert.equal(result.data.card.lane,'doing');
  assert.deepEqual((await f.receipt(0,...command)).data,result.data);
  assert.equal((await f.call('thread.board',{}) as RpcResult<'thread.board'>).version,result.data.version);
  assert.equal((await f.receipt(1,...base,'review','--expected-version',first.version)).error.code,'conflict');
  assert.equal((await f.receipt(1,...base,'merged')).error.code,'conflict');
  await f.receipt(2,...base,'auto','--before',id);
  await f.receipt(2,...base,'bogus');
  assert.equal((await f.receipt(0,...base,'auto')).data.card.lane,'todo');
  assert.equal((await f.receipt(0,'thread','board','--archived')).data.cards.length,0);
  assert.match((await f.invoke(['thread','board'])).output.join('\n'),/命令行与界面/);
  assert.equal(f.adapter.sessions.length,0);
});
