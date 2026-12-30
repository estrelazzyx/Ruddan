// DP-11、FR-ORG-01/03/10/11。经正式命令入口只访问临时回环服务。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { type DelegationTask } from '@marina/contracts';
import { jobHost } from '../../server/test/job-host.ts';
import { waitFor } from '../../server/test/helpers.ts';
import { run } from '../src/main.ts';

async function fixture(t: TestContext, efforts: string[] = []) {
  const host = await jobHost(t, {}, [], efforts);
  const { id } = await host.create();
  let { url } = await host.app.listen(0);
  const parent = id.slice(0, 12);
  async function restart() {
    await host.restart();
    url = (await host.app.listen(0)).url;
  }
  const env = () => ({ HOME: host.dir, MARINA_HOME: host.dir, MARINA_URL: url });
  async function invoke(args: string[], json = true) {
    const lines: string[] = [];
    const code = await run(['delegate', ...args, ...(json ? ['--json'] : [])], {
      out: line => lines.push(line), err: line => assert.fail(line),
    }, env());
    return { code, lines };
  }
  async function cli(expected: number, ...args: string[]) {
    const result = await invoke(args);
    assert.equal(result.code, expected, result.lines.join('\n'));
    assert.equal(result.lines.length, 1);
    const receipt = JSON.parse(result.lines[0]!);
    assert.equal(receipt.ok, !expected);
    assert.equal(receipt.command, 'delegate ' + args[0]);
    assert.ok(Array.isArray(receipt.next));
    return receipt;
  }
  const row = () => host.app.orchestrator.delegation!.list(id).tasks[0]!;
  const state = async (value: DelegationTask['state']) => {
    await waitFor(() => row().state === value, value);
    return row();
  };
  return { host, id, parent, cli, state, row, restart, invoke, env };
}

const current = (task: DelegationTask) => [task.taskId.slice(0, 15), '--attempt', String(task.attempts.at(-1)!.n)];

it('DP-11 · CLI 派发到新工作树，合作消息不替代审批，重复命令只执行一次', async t => {
  const { host, parent, id, state, cli, invoke } = await fixture(t);
  const key = randomUUID();
  const args = ['create', parent, 'ask-permission', '--title', '核对\n委派', '--agent', 'codex', '--worktree', 'new',
    '--model', 'test-model', '--idempotency-key', key];
  const first = await cli(0, ...args);
  const job = await state('waiting');
  const child = job.childThreadId!;
  const thread = host.app.orchestrator.getThread(child)!;
  assert.equal(thread.mode, 'supervised');
  assert.equal(thread.model, 'test-model');
  assert.notEqual(thread.cwd, host.repo);
  assert.equal(first.data.commandId, key);
  assert.equal(first.data.threadId, id);
  assert.ok(first.next.some((s: string) => s.includes('delegate list ' + id)));
  assert.equal((await cli(0, ...args)).data.task.taskId, job.taskId);
  assert.equal((await cli(1, ...args.slice(0, 2), '不同内容', ...args.slice(3))).error.code, 'conflict');
  assert.equal(host.codex.sessions.length, 1);
  const mail = ['message', parent, ...current(job), '等人审批', '--idempotency-key', randomUUID()];
  const letter = (await cli(0, ...mail)).data.message;
  assert.equal(letter.delivery, 'pending');
  assert.equal((await cli(0, ...mail)).data.message.id, letter.id);
  const list = (await cli(0, 'list', parent)).data;
  assert.equal(list.tasks[0].attempts[0].state, 'waiting');
  assert.ok(!('messages' in list));
  assert.equal((await cli(0, 'list', child, '--messages')).data.parent.taskId, job.taskId);
  const worker = host.codex.sessions[0]!;
  assert.deepEqual(worker.received, ['write:ask-permission']);
  const approval = host.app.orchestrator.store.listOpenInboxItems(child)[0]!;
  await host.call('inbox.resolve', { itemId: approval.id, response: { optionId: 'deny' } });
  worker.finishTurn();
  await state('completed');
  assert.equal((await cli(0, ...mail)).data.message.delivery, 'delivered');
  await cli(0, 'message', child, ...current(job), '给父对话反馈');
  await waitFor(() => host.claude.sessions[0]?.received.length === 1, '反向消息');
  assert.deepEqual(host.claude.sessions[0]?.received, ['write:[协作消息] 给父对话反馈']);
  assert.equal((await cli(0, 'list', id, '--messages')).data.messages.length, 2);
  const human = await invoke(['list', id, '--messages'], false);
  assert.ok(human.lines.some(line => line.includes('核对 委派')));
  assert.ok(human.lines.every(line => !line.includes('\n')));
  assert.equal(human.lines.filter(line => line.includes('等人审批')).length, 1);
});

it('DP-11 · 熔断、按编号复位、人工重试；旧停止指令不能命中新尝试', async t => {
  const { host, parent, cli, row, state } = await fixture(t);
  host.codex.failNextSpawn = true;
  await cli(0, 'create', parent, 'hang', '--agent', 'codex');
  const first = await state('failed');
  host.codex.failNextSpawn = true;
  await cli(0, 'retry', parent, ...current(first));
  const second = await state('failed');
  host.codex.failNextSpawn = true;
  await cli(0, 'retry', parent, ...current(second));
  const open = await state('circuitOpen');
  assert.equal(open.consecutiveStartFailures, 3);
  assert.equal((await cli(1, 'retry', parent, ...current(open))).error.code, 'conflict');
  const reset = await cli(0, 'reset', parent, ...current(open));
  assert.equal(reset.data.task.state, 'pending');
  assert.equal(host.codex.sessions.length, 0);
  const args = ['retry', parent, ...current(open), '--idempotency-key', randomUUID()];
  await cli(0, ...args);
  const running = await state('running');
  assert.equal((await cli(0, ...args)).data.task.attempts.length, 4);
  await cli(2, 'stop', parent, first.taskId, '--attempt', first.attempts[0]!.id.slice(0, 16));
  const stale = await cli(1, 'stop', parent, first.taskId, '--attempt', first.attempts[0]!.id);
  assert.equal(stale.error.code, 'conflict');
  assert.match(stale.next[0], /delegate list/);
  assert.equal((await cli(1, 'message', parent, ...current(first), '旧稿')).error.code, 'conflict');
  assert.equal(row().state, 'running');
  assert.deepEqual(host.codex.sessions[0]!.received, ['write:hang']);
  await cli(0, 'stop', parent, ...current(running));
  await state('stopped');
  assert.equal(host.codex.sessions.length, 1);
});

it('DP-11 · 退出证据缺失时不推断，未提供实际退出码不能解除未知状态', async t => {
  const { host, parent, cli, restart, row, state } = await fixture(t);
  await cli(0, 'create', parent, 'hang', '--agent', 'codex');
  const target = await state('running');
  await restart();
  assert.equal(row().state, 'unknown');
  const args = ['confirm-stopped', parent, ...current(target)];
  await cli(2, ...args);
  for (const invalid of ['2147483648', '0x0', '1.2', '1e3']) await cli(2, ...args, '--exit-code', invalid);
  assert.equal(row().state, 'unknown');
  await cli(0, ...args, '--exit-code', '0');
  assert.equal(row().state, 'stopped');
  assert.equal(host.codex.sessions.length, 1);
});

it('DP-11 · CLI 拒绝错误参数、缺少尝试编号和错误的父任务选择，不发消息', async t => {
  const { host, id, parent, cli, state } = await fixture(t);
  await cli(2, 'create', parent, '说明');
  await cli(2, 'create', parent, '说明', '--agent', 'codex', '--worktree', 'other');
  await cli(2, 'create', parent, '说明', '--agent', 'codex', '--mode', 'fullAccess');
  assert.equal(host.codex.sessions.length, 0);
  await cli(0, 'create', parent, 'hang', '--agent', 'codex');
  const target = await state('running');
  await cli(2, 'stop', parent, target.taskId);
  await cli(2, 'message', parent, target.taskId, '文字');
  await cli(1, 'stop', target.childThreadId!, ...current(target));
  await cli(1, 'message', parent, 'missing', '--attempt', target.attempts[0]!.id, '文字');
  assert.deepEqual(host.codex.sessions[0]!.received, ['write:hang']);
  const list = await host.call('delegation.list', { threadId: id });
  assert.equal(list.messages.length, 0);
  assert.equal(list.tasks[0]?.state, 'running');
});

it('FR-ORG-01/02 · CLI 同名任务的强度、父子记录及重试回执按任务区分', async t => {
  const { host, parent, cli, invoke, state, restart } = await fixture(t, ['claude', 'codex']);
  host.codex.failNextSpawn = true;
  const args = ['create', parent, '请检查', '--title', '复核', '--agent', 'codex', '--model', 'gpt-5.5', '--effort', 'high'];
  await cli(0, ...args);
  const first = await state('failed');
  await restart();
  const retried = (await cli(0, 'retry', parent, ...current(first))).data.task;
  assert.equal(retried.effort, 'high');
  const done = await state('completed');
  assert.equal(done.attempts.length, 2);
  assert.equal((await cli(0, 'list', done.childThreadId!)).data.parent.effort, 'high');
  const other = (await cli(0, ...args.slice(0, 6), 'claude', '--model', 'opus', '--effort', 'max')).data.task;
  const result = (await cli(0, 'list', parent)).data.tasks as DelegationTask[];
  assert.equal(result.length, 2);
  assert.equal(result.find(task => task.taskId === other.taskId)?.effort, 'max');
  assert.equal(result.find(task => task.taskId === first.taskId)?.effort, 'high');
  const human = (await invoke(['list', parent], false)).lines.join('\n');
  assert.match(human, /codex · gpt-5\.5 · 推理强度 high/);
  assert.match(human, /claude · opus · 推理强度 max/);
  assert.match(human, new RegExp(first.taskId));
  assert.match(human, new RegExp(other.taskId));
  await cli(2, 'retry', parent, ...current(first), '--effort', 'low');
  await cli(1, ...args.slice(0, -1), 'max');
  assert.equal((await cli(0, 'list', parent)).data.tasks.length, 2);
});

it('DP-11 · 按 CLI 指引核对安装、批准、重启、继续原尝试，重复回执不重装', async t=>{
  const {host,id,parent,cli,state,invoke,restart,env}=await fixture(t);
  const install=[process.execPath,'-e',"require('node:fs').appendFileSync('done.txt','installed')"];
  writeFileSync(join(host.repo,'marina.json'),JSON.stringify({install}));
  await cli(0,'create',parent,'生成说明','--agent','codex','--worktree','new');
  const task=await state('waiting');
  const child=task.childThreadId!;
  const summary=async()=> (await invoke(['list',parent],false)).lines.join('\n');
  const workspace=async (...args:string[])=>{
    const lines:string[]=[];
    const code=await run(['workspace',...args,'--json'],{out:row=>lines.push(row),err:row=>assert.fail(row)},env());
    assert.equal(code,0,lines.join('\n'));
    return JSON.parse(lines[0]!).data;
  };
  const hold=await summary();
  assert.ok(hold.includes('ruddan workspace install-info '+child));
  assert.ok(hold.includes('ruddan delegate retry '+id+' '+task.taskId+' --attempt 1'));
  const info=await workspace('install-info',child);
  assert.deepEqual(info.command,install);
  assert.equal(info.state,'pending-approval');
  await workspace('approve-install',child,'--expected-version',info.version);
  await restart();
  assert.match(await summary(),/待继续/);
  assert.equal(host.codex.sessions.length,0);
  const again=['retry',parent,...current(task),'--idempotency-key',randomUUID()];
  await cli(0,...again);
  const done=await state('completed');
  await cli(0,...again);
  assert.deepEqual(done.attempts.map(a=>a.id),task.attempts.map(a=>a.id));
  assert.equal(readFileSync(join(info.cwd,'done.txt'),'utf8'),'installed');
  assert.equal(host.codex.sessions.length,1);
  assert.deepEqual(host.codex.sessions[0]?.received,['write:生成说明']);
});
