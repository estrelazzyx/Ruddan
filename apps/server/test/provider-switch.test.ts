import assert from 'node:assert/strict';
import { readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { type ProviderTarget, type RpcMethodName, type RpcParams, type RpcResult } from '@marina/contracts';
import type { ProviderAdapter } from '@marina/provider-core';
import { createApp } from '../src/app.ts';
import { dispatch } from '../src/rpc.ts';
import { scratch } from '../src/workspace/test-helpers.ts';
import { holdWorkspace } from '../src/workspace/usage.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { local, providerFixture } from './provider-fixture.ts';
import { waitFor } from './helpers.ts';

const targetFor = (instanceId: string | null, changed: Partial<ProviderTarget> = {}): ProviderTarget => ({
  driverId: 'opencode', instanceId, history: 'auto', model: null, maxChars: 4096, ...changed,
});
const denied = { code: 'permission_denied' };
const conflict = { code: 'conflict' };
const invalid = { code: 'invalid_params' };

it('FR-PRV-08 同一驱动更换账号，按预览发送一次。历史与命令分开，原始长消息完整，重启沿用新身份', async t => {
  const f = providerFixture(t);
  const a = await f.save('原团队');
  const b = await f.save('个人');
  const { id: threadId, cwd } = await f.thread(a.id, '资料');
  await f.send(threadId, '只需要处理这份示例');
  await f.completed(threadId);
  const spec = () => f.app.orchestrator.store.getThreadSpec(threadId)!;
  const before = spec();
  const target = targetFor(b.id, { maxChars: 1024 });
  const view = await f.call('thread.previewSwitch', { threadId, target });
  assert.equal(view.history, 'transfer');
  assert.match(view.context!, /只需要处理这份示例/);
  assert.ok(view.context!.length <= target.maxChars);
  assert.equal(view.stats?.originalRequest, 'full');
  assert.deepEqual(spec(), before);
  assert.equal(f.launches().length, 1);
  assert.doesNotMatch(JSON.stringify(view), /MARINA_GROUP|home=|\.fake-opencode|--log-level/);
  const text = '  下一条\n' + '保留🧭'.repeat(4000) + '最后这行也保留  ';
  const input = { threadId, target, text, expectedVersion: view.version, clientMessageId: 'switch-once' };
  const [first, second] = await Promise.all([f.call('thread.switchProvider', input), f.call('thread.switchProvider', input)]);
  assert.deepEqual(first, second);
  await f.completed(threadId, 2);
  assert.deepEqual(await f.call('thread.switchProvider', input), first);
  assert.equal(spec().providerInstanceId, b.id);
  assert.notEqual(spec().resumeSessionId, before.resumeSessionId);
  assert.deepEqual(f.launches().map(entry => entry.home), [a.dataDir, b.dataDir]);
  const requests = readFileSync(join(cwd, '.fake-opencode-requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const prompts = requests.filter(r => r.path.endsWith('/prompt')).map(r => r.body.text);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1], view.context + '\n\n---\n\n' + text);
  const events = f.events(threadId);
  assert.equal(events.filter(e => e.type === 'thread.providerChanged').length, 1);
  const user = events.filter(e => e.type === 'user.message').at(-1)!;
  assert.equal(user.text, text);
  assert.equal(user.transferred, true);
  assert.equal(events.filter(e => e.type === 'message.delivery' && e.messageId === input.clientMessageId && e.state === 'sent').length, 1);
  await assert.rejects(f.call('thread.retry', { threadId }), conflict);
  await f.restart();
  assert.deepEqual(await f.call('thread.switchProvider', input), first);
  assert.equal(f.launches().length, 2);
  await f.send(threadId, '继续');
  await f.completed(threadId, 3);
  assert.equal(f.launches().at(-1)!.home, b.dataDir);
  assert.equal((await f.call('thread.list', {})).threads.length, 1);
});

it('FR-PRV-08 旧预览、目标变更、身份目录被替换、越权与注入启动选项均不发送', async t => {
  const f = providerFixture(t);
  const a = await f.save('A');
  const b = await f.save('B');
  const { id: threadId } = await f.thread(a.id, '工作目录');
  await f.send(threadId, '原始请求');
  await f.completed(threadId);
  const target = targetFor(b.id);
  const preview = () => f.call('thread.previewSwitch', { threadId, target });
  const send = async () => ({ threadId, target, text: '转交', expectedVersion: (await preview()).version, clientMessageId: 'switch' });
  const request = await send();
  for (const conn of [{ ...local, restrictToThread: threadId }, { ...local, scopes: ['thread:read', 'thread:write'] as const },
    { ...local, scopes: ['thread:read', 'thread:write', 'terminal:operate'] as const }]) {
    await assert.rejects(f.call('thread.previewSwitch', { threadId, target }, conn), denied);
    await assert.rejects(f.call('thread.switchProvider', request, conn), denied);
  }
  for (const change of [{ maxChars: 511 }, { maxChars: 32769 }, { history: 'unknown' }, { env: {} },
    { command: ['/tmp/no'] }, { model: '-arg' }, { instanceId: '' }]) {
    await assert.rejects(f.raw('thread.previewSwitch', { threadId, target: { ...target, ...change } }), invalid);
    await assert.rejects(f.raw('thread.switchProvider', { ...request, target: { ...target, ...change } }), invalid);
  }
  for (const change of [{ clientMessageId: null }, { text: '   ' }, { env: {} }, { model: 'other' }, { followUp: 'queue' }]) {
    await assert.rejects(f.raw('thread.switchProvider', { ...request, ...change }), invalid);
  }
  await assert.rejects(f.call('thread.switchProvider', { ...request, target: { ...target, maxChars: 900 } }), conflict);
  await f.send(threadId, '另一设备发来新内容');
  await f.completed(threadId, 2);
  await assert.rejects(f.call('thread.switchProvider', request), conflict);
  const current = await send();
  await f.call('provider.saveInstance', { id: b.id, expectedUpdatedAt: b.updatedAt, config: f.config('B2') });
  await assert.rejects(f.call('thread.switchProvider', current), conflict);
  const replacement = await send();
  renameSync(b.dataDir, b.dataDir + '-moved');
  await assert.rejects(f.call('thread.switchProvider', replacement), conflict);
  assert.equal(f.app.orchestrator.getThread(threadId)?.provider.instanceId, a.id);
  assert.equal(f.launches().length, 1);
  assert.equal(f.events(threadId).filter(e => e.type === 'thread.providerChanged').length, 0);
});

async function modelHost(t: TestContext) {
  const tmp = scratch('switch');
  const driver = new FakeAdapter();
  const adapter = (id: string): ProviderAdapter => ({
    id, capabilities: { ...driver.capabilities, supportsResume: true, supportsModelSelection: true },
    startSession(input, emit) {
      const session = driver.startSession(input, emit);
      emit({ type: 'session.ready', sessionId: input.resumeSessionId ?? 'session-' + driver.sessions.length });
      return session;
    },
  });
  const app = createApp({ dataDir: join(tmp.dir, 'host'), idleReclaim: false, knownBinaries: [],
    adapters: new Map([['codex', adapter('codex')], ['claude', adapter('claude')]]) });
  t.after(async () => { try { await app.close(); } finally { tmp.cleanup(); } });
  const call = <M extends RpcMethodName>(method: M, params: RpcParams<M>) =>
    dispatch(app.ctx, local, method, params) as Promise<RpcResult<M>>;
  const { thread } = await call('thread.create', { driverId: 'codex', cwd: tmp.dir, model: 'one',
    command: [process.execPath, 'bound-to-A'], env: { MARINA_GROUP: 'source' } });
  const id = thread.id;
  const preview = (target: ProviderTarget) => call('thread.previewSwitch', { threadId: id, target });
  let counter = 0;
  const change = async (target: ProviderTarget, text: string) => {
    const plan = await preview(target);
    const n = ++counter;
    await call('thread.switchProvider', { threadId: id, target, clientMessageId: 'msg-' + n,
      expectedVersion: plan.version, text });
    await waitFor(() => app.orchestrator.getThread(id)?.status === 'idle', '切换后完成');
    return plan;
  };
  const send = async (text: string) => {
    await call('thread.send', { threadId: id, text });
    await waitFor(() => !!driver.sessions[0]?.received.length, '原始消息已送达');
  };
  const model = (name: string, history: ProviderTarget['history'] = 'auto') =>
    targetFor(null, { driverId: 'codex', model: name, history });
  return { app, driver, call, id, change, preview, send, model };
}

it('FR-PRV-08 原生模型切换只送新输入，跨提供方不复用原账号、启动参数和会话', async t => {
  const f = await modelHost(t);
  await f.send('原始任务');
  const old = f.driver.sessions[0]!;
  const plan = await f.change(f.model('two'), '切换模型');
  assert.equal(plan.history, 'native');
  assert.equal(plan.context, null);
  assert.equal(old.alive, false);
  const native = f.driver.sessions[1]!;
  assert.equal(native.input.resumeSessionId, 'session-1');
  assert.equal(native.input.requireResume, true);
  assert.equal(native.input.model, 'two');
  assert.deepEqual(native.received, ['write:切换模型']);
  assert.deepEqual(native.input.command, [process.execPath, 'bound-to-A']);
  assert.equal(native.input.env?.MARINA_GROUP, 'source');
  const { instance } = await f.call('provider.saveInstance', { config: {
    label: '新身份', driverId: 'claude', program: process.execPath, args: [], env: { MARINA_GROUP: 'destination' },
    dataDir: null, maxConcurrentTurns: 1,
  } });
  const target = targetFor(instance.id, { driverId: 'claude', model: 'three' });
  const transfer = await f.change(target, '当前内容');
  assert.equal(transfer.history, 'transfer');
  assert.match(transfer.context!, /原始任务[\s\S]*切换模型/);
  const dest = f.driver.sessions[2]!;
  assert.equal(dest.input.resumeSessionId, null);
  assert.equal(dest.input.model, 'three');
  assert.deepEqual(dest.input.command, [process.execPath]);
  assert.equal(dest.input.env?.MARINA_GROUP, 'destination');
  assert.equal(dest.input.env?.HOME, instance.dataDir);
  assert.deepEqual(dest.received, ['write:' + transfer.context + '\n\n---\n\n当前内容']);
  assert.equal((await f.call('thread.get', { threadId: f.id })).thread.driverId, 'claude');
  assert.equal((await f.call('thread.list', {})).threads.length, 1);
});

it('FR-PRV-08 任务和审批未完成时拒绝切换。主动不带历史后，再次转移也不复活旧对话', async t => {
  const f = await modelHost(t);
  await f.send('hang');
  await assert.rejects(f.preview(f.model('two')), conflict);
  f.driver.sessions[0]!.finishTurn();
  await f.send('ask-question');
  await assert.rejects(f.preview(f.model('two')), conflict);
  f.driver.sessions[0]!.finishTurn();
  const empty = await f.change(f.model('two', 'fresh'), '重头开始');
  assert.equal(empty.history, 'none');
  assert.equal(f.driver.sessions[1]?.input.resumeSessionId, null);
  const next = await f.preview(f.model('three', 'transfer'));
  assert.match(next.context!, /重头开始/);
  assert.doesNotMatch(next.context!, /hang|ask-question/);
});

it('FR-PRV-08 正在验证时不转交。已退出的旧程序无法在下一次启动前改写会话标识和对话', async t => {
  const f = await modelHost(t);
  await f.send('原任务');
  const old = f.driver.sessions[0]!;
  const release = holdWorkspace(f.app.orchestrator, f.id);
  try { await assert.rejects(f.preview(f.model('two')), conflict); }
  finally { release(); }
  old.exit(0);
  const { store } = f.app.orchestrator;
  const seq = store.getThread(f.id)!.lastSeq;
  old.report({ type: 'session.ready', sessionId: 'stale' });
  old.report({ type: 'text.delta', text: '不可转交' });
  assert.equal(store.getThread(f.id)!.lastSeq, seq);
  assert.equal(store.getThreadSpec(f.id)?.resumeSessionId, 'session-1');
  assert.doesNotMatch((await f.preview(f.model('two', 'transfer'))).context!, /不可转交/);
});
