import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { permissionRulesFor } from '@marina/provider-opencode';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import { createApp } from '../src/app.ts';
import { LazyShellPath } from '../src/discover.ts';
import { scratch } from '../src/workspace/test-helpers.ts';
import { waitFor } from './helpers.ts';

const program = fileURLToPath(new URL('../../../packages/provider-opencode/test/fixtures/fake-opencode.mjs', import.meta.url));
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

/** 只替换命令行另一端，经过正式驱动装配、WebSocket、编排器和 SQLite 投影。 */
async function fixture(t: TestContext, version = '2.6.7') {
  const tmp = scratch('oc-live');
  const root = realpathSync(tmp.dir);
  const cwd = join(root, '项目 空格');
  const binary = join(root, 'opencode');
  const registry = join(cwd, '.fake-opencode-sessions.json');
  const log = join(cwd, '.fake-opencode-requests.jsonl');
  mkdirSync(cwd);
  const previous = process.env.MARINA_TEST_UNRELATED;
  process.env.MARINA_TEST_UNRELATED = 'not-for-the-provider';
  writeFileSync(binary, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "opencode v' + version + '"; exit 0; fi',
    'if [ -n "$MARINA_TEST_UNRELATED" ]; then exit 23; fi',
    'exec ' + quote(process.execPath) + ' ' + quote(program) + ' "$@"' + (version.startsWith('1.') ? ' --fake-generation=1' : ''),
  ].join('\n') + '\n', { mode: 0o700 });
  t.mock.method(LazyShellPath.prototype, 'get', async () => null);
  const boot = async () => {
    const app = createApp({ dataDir: join(root, 'host'), knownBinaries: ['opencode'], idleReclaim: false });
    const { url } = await app.listen(0);
    const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    return { app, client };
  };
  let host = await boot();
  const close = async () => { host.client.dispose(); await host.app.close(); };
  t.after(async () => {
    try { await close(); } finally {
      if (previous === undefined) delete process.env.MARINA_TEST_UNRELATED;
      else process.env.MARINA_TEST_UNRELATED = previous;
      tmp.cleanup();
    }
  });
  await host.client.call('provider.setPath', { binary: 'opencode', path: binary, expectedPath: null });
  const scan = async () => {
    await host.client.call('onboarding.acknowledge', {});
    return host.client.call('onboarding.scan', {});
  };
  const restart = async (before: () => void) => { await close(); before(); host = await boot(); };
  const traffic = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  const events = (id: string) => host.app.orchestrator.readEvents(id, 1, 200).map(e => e.payload);
  return { get app() { return host.app; }, get client() { return host.client; }, cwd, binary, registry, scan, traffic, events, restart };
}

it('FR-PRV-02 OpenCode 2.6.7 录制回放，从首次使用到拒绝审批、命令结果与用量投影', async t => {
  const f = await fixture(t);
  const { client, app } = f;
  const { adapters } = await client.call('provider.adapters', {});
  assert.deepEqual(adapters.map(d => d.id).sort(), ['acp', 'claude', 'codex', 'opencode', 'pty']);
  const driver = adapters.find(d => d.id === 'opencode')!;
  assert.deepEqual(driver.capabilities.permissionModes, ['supervised', 'autoAcceptEdits', 'fullAccess']);
  const scan = await f.scan();
  assert.deepEqual(scan.summary.selectable, ['opencode']);
  assert.equal(scan.summary.agents[0]?.version, '2.6.7');
  assert.deepEqual(f.traffic(), []);
  const project = await client.call('onboarding.openProject', { path: f.cwd, revision: scan.revision });
  const payload = { text: 'replay-approval', driverId: 'opencode', revision: project.revision };
  const first = await client.call('onboarding.firstMessage', payload);
  const threadId = first.thread!.id;
  assert.equal(first.thread!.mode, 'supervised');
  assert.equal(first.thread!.command[0], f.binary);
  assert.equal((await client.call('onboarding.firstMessage', payload)).thread?.id, threadId);
  await waitFor(() => app.orchestrator.getThread(threadId)?.status === 'waiting', '真实协议审批', 12000);
  const { items } = await client.call('inbox.list', { kinds: ['approval'] });
  assert.equal(items.length, 1);
  const item = items[0]!;
  assert.equal(item.threadId, threadId);
  assert.match(item.summary, /pwd/);
  assert.deepEqual(item.command, ['pwd']);
  assert.deepEqual(item.options?.map(o => o.id), ['once', 'always', 'reject']);
  const answer = { itemId: item.id, response: { optionId: 'reject' }, commandId: 'deny-one' };
  await client.call('inbox.resolve', answer);
  await client.call('inbox.resolve', answer);
  await waitFor(() => app.orchestrator.getThread(threadId)?.statusReason === 'turn:completed', '回放收尾', 12000);
  assert.deepEqual((await client.call('inbox.list', { kinds: ['approval'] })).items, []);
  const events = (await client.call('thread.history', { threadId })).events.map(e => e.payload);
  assert.deepEqual(events.filter(e => e.type === 'message.delivery').map(e => e.state), ['sent']);
  for (const type of ['user.message', 'tool.call', 'permission.request', 'inbox.resolved', 'tool.result', 'usage', 'turn.end']) {
    assert.equal(events.filter(p => p.type === type).length, 1, type);
  }
  assert.equal(events.filter(p => p.type === 'text.delta').map(p => p.text).join(''), '本机测试模型已收到。');
  const tool = events.find(p => p.type === 'tool.call')!;
  assert.equal(tool.name, 'shell');
  assert.partialDeepStrictEqual(events.find(p => p.type === 'tool.result'), { callId: tool.callId, ok: false });
  const summary = await client.call('usage.summary', { source: 'marina' });
  assert.partialDeepStrictEqual(summary.byProvider[0], { provider: 'opencode', model: 'local', inputTokens: 246, outputTokens: 18 });
  const http = f.traffic();
  assert.ok(http.every(row => row.authorized));
  assert.equal(http.filter(r => r.path.endsWith('/prompt')).length, 1);
  assert.deepEqual(http.filter(r => r.path.endsWith('/reply')).map(r => r.body.decision), ['reject']);
  assert.deepEqual(http.find(r => r.path === '/api/session').body.permissions, permissionRulesFor('supervised'));
});

it('FR-PRV-05/06 停止后重启，复用原会话，重新核对权限才送出下一条消息', async t => {
  const f = await fixture(t);
  const { thread } = await f.client.call('thread.create', {
    cwd: f.cwd, command: ['opencode', '--log-level', 'debug'], driverId: 'opencode',
  });
  const threadId = thread.id;
  await f.client.call('thread.send', { threadId, text: 'long' });
  await waitFor(() => f.events(threadId).some(p => p.type === 'text.delta'), '收到第一条增量', 12000);
  await f.client.call('thread.stop', { threadId });
  await waitFor(() => f.events(threadId).some(p => p.type === 'turn.end' && p.reason === 'stopped'), '停止收尾', 12000);
  const sessionId = f.app.orchestrator.store.getThreadSpec(threadId)?.resumeSessionId;
  assert.ok(sessionId);
  await f.restart(() => {
    const state = JSON.parse(readFileSync(f.registry, 'utf8'));
    assert.equal(state.sessions[0].id, sessionId);
    state.sessions[0].permissions = [];
    writeFileSync(f.registry, JSON.stringify(state));
  });
  await f.client.call('thread.send', { threadId, text: '继续' });
  await waitFor(() => f.events(threadId).some(p => p.type === 'turn.end' && p.reason === 'completed'), '恢复原会话', 12000);
  const http = f.traffic();
  assert.equal(http.filter(r => r.path === '/api/session' && r.method === 'POST').length, 1);
  assert.equal(http.filter(r => r.path.endsWith('/interrupt')).length, 1);
  assert.deepEqual(http.filter(r => r.method === 'PATCH').map(r => r.body.permissions), [permissionRulesFor('supervised')]);
  const writes = http.filter(r => r.method !== 'GET');
  assert.deepEqual(writes.slice(-2).map(r => r.method), ['PATCH', 'POST']);
  assert.deepEqual(writes.filter(r => r.path.endsWith('/prompt')).map(r => r.body.text), ['long', '继续']);
  await f.restart(() => {
    const state = JSON.parse(readFileSync(f.registry, 'utf8'));
    state.sessions[0].directory = '/other-directory';
    writeFileSync(f.registry, JSON.stringify(state));
  });
  await f.client.call('thread.send', { threadId, text: '不能错发到别处' });
  await waitFor(() => f.app.orchestrator.getThread(threadId)?.status === 'failed', '目录不符时拒绝恢复', 12000);
  assert.equal(f.traffic().filter(r => r.path.endsWith('/prompt')).length, 2);
  assert.deepEqual(f.events(threadId).filter(e => e.type === 'message.delivery').map(e => e.state), ['sent', 'sent', 'failed']);
});

it('FR-PRV-14 旧版会展示升级引导，手动指定时不向第一代服务发送消息', async t => {
  const f = await fixture(t, '1.18.32');
  const { summary } = await f.scan();
  assert.equal(summary.agents[0]?.status, 'unsupportedVersion');
  assert.deepEqual(summary.selectable, []);
  assert.equal(summary.guidance[0]?.id, 'opencode');
  const { thread } = await f.client.call('thread.create', { driverId: 'opencode', command: ['opencode'], cwd: f.cwd });
  await f.client.call('thread.send', { threadId: thread.id, text: '未支持的版本' });
  await waitFor(() => f.app.orchestrator.getThread(thread.id)?.status === 'failed', '拒绝第一代服务', 12000);
  assert.ok(f.events(thread.id).some(p => p.type === 'error' && p.message.includes('第 1 代')));
  assert.ok(f.traffic().every(r => r.method === 'GET'));
  assert.deepEqual(f.events(thread.id).filter(e => e.type === 'message.delivery').map(e => e.state), ['failed']);
  assert.equal((await f.client.call('inbox.list', { kinds: ['failed'] })).items[0]?.threadId, thread.id);
});

it('FR-PRV-06 回合被打断时撤回未答复审批，下一轮不再可以处理上轮请求', async t => {
  const f = await fixture(t);
  const { thread } = await f.client.call('thread.create', { driverId: 'opencode', command: ['opencode'], cwd: f.cwd });
  const threadId = thread.id;
  await f.client.call('thread.send', { threadId, text: 'ask' });
  await waitFor(() => f.app.orchestrator.getThread(threadId)?.status === 'waiting', '等待答复', 12000);
  const item = (await f.client.call('inbox.list', { kinds: ['approval'] })).items[0]!;
  await f.client.call('thread.stop', { threadId });
  await waitFor(() => f.events(threadId).some(p => p.type === 'turn.end' && p.reason === 'stopped'), '停止本轮', 12000);
  assert.deepEqual((await f.client.call('inbox.list', { kinds: ['approval'] })).items, []);
  const closed = f.events(threadId).filter(e => e.type === 'inbox.resolved');
  assert.equal(closed.length, 1);
  assert.equal(closed[0]?.by, 'system');
  await assert.rejects(f.client.call('inbox.resolve', { itemId: item.id, response: { optionId: 'once' } }));
  assert.ok(!f.traffic().some(r => r.path.endsWith('/reply')));
  await f.client.call('thread.send', { threadId, text: 'fail' });
  await waitFor(() => f.app.orchestrator.getThread(threadId)?.status === 'failed', '回合失败', 12000);
  assert.equal(f.app.orchestrator.getThread(threadId)?.statusReason, 'turn:error');
  assert.equal((await f.client.call('inbox.list', { kinds: ['failed'] })).items.length, 1);
});

it('FR-PRV-05 异步收据未到时不重复发送，不阻塞停止，回执丢失也绝不标成已送达', async t => {
  const f = await fixture(t);
  const { thread } = await f.client.call('thread.create', { driverId: 'opencode', command: ['opencode'], cwd: f.cwd });
  const threadId = thread.id;
  const request = { threadId, text: 'delay-ack', clientMessageId: 'delayed' };
  await f.client.call('thread.send', request);
  await waitFor(() => f.events(threadId).some(e => e.type === 'text.delta'), '先收到增量', 12000);
  assert.ok(!f.events(threadId).some(e => e.type === 'message.delivery'));
  await f.client.call('thread.send', request);
  await f.client.call('thread.stop', { threadId });
  // HTTP 回执和事件流走两条连接，收到顺序不确定，必须分别确认。
  await waitFor(() => f.events(threadId).some(e => e.type === 'message.delivery'), '收到回执', 12000);
  await waitFor(() => f.events(threadId).some(e => e.type === 'turn.end'), '收到回合结果', 12000);
  const events = f.events(threadId);
  assert.ok(events.some(e => e.type === 'turn.end' && e.reason === 'stopped'));
  assert.deepEqual(events.filter(e => e.type === 'message.delivery').map(e => e.state), ['sent']);
  assert.equal(f.traffic().filter(r => r.path.endsWith('/prompt')).length, 1);
  await f.client.call('thread.send', { threadId, text: 'drop-ack', clientMessageId: 'lost' });
  await waitFor(() => f.events(threadId).some(e => e.type === 'message.delivery' && e.messageId === 'lost'), '接收未确认结果', 12000);
  assert.deepEqual(f.events(threadId).filter(e => e.type === 'message.delivery').map(e => e.state), ['sent', 'unconfirmed']);
  await f.client.call('thread.send', { threadId, text: 'drop-ack', clientMessageId: 'lost' });
  assert.equal(f.traffic().filter(r => r.path.endsWith('/prompt')).length, 2);
});

it('服务在 HTTP 回执之前重启，恢复时只标记为未确认，原幂等键不能触发第二次发送', async t => {
  const f = await fixture(t);
  const { thread } = await f.client.call('thread.create', { driverId: 'opencode', command: ['opencode'], cwd: f.cwd });
  const threadId = thread.id;
  const request = { threadId, text: 'delay-ack', clientMessageId: 'restart' };
  await f.client.call('thread.send', request);
  await waitFor(() => f.events(threadId).some(e => e.type === 'text.delta'), '收到第一段', 12000);
  assert.equal(f.app.orchestrator.store.listPendingEffects().length, 1);
  await f.restart(() => {});
  await f.client.call('thread.send', request);
  assert.deepEqual(f.events(threadId).filter(e => e.type === 'message.delivery').map(e => e.state), ['unconfirmed']);
  assert.equal(f.traffic().filter(r => r.path.endsWith('/prompt')).length, 1);
  assert.equal(f.app.orchestrator.store.listPendingEffects().length, 0);
});

it('FR-PRV-06 服务事件流断开时重查会话结论和待办。不能确认结论时不伪报成功', async t => {
  const f = await fixture(t);
  const { thread } = await f.client.call('thread.create', { driverId: 'opencode', command: ['opencode'], cwd: f.cwd });
  const threadId = thread.id;
  const send = (text: string) => f.client.call('thread.send', { threadId, text });
  const ends = () => f.events(threadId).filter(e => e.type === 'turn.end').map(e => e.reason);
  await send('drop-end');
  await waitFor(() => ends().length === 1, '补齐断线期间的最终状态', 7000);
  assert.deepEqual(ends(), ['completed']);
  assert.ok(f.events(threadId).some(e => e.type === 'notice' && e.message.includes('不完整')));
  await send('drop-new-ask');
  await waitFor(() => f.app.orchestrator.getThread(threadId)?.status === 'waiting', '断线期间新提出的审批', 7000);
  const item = (await f.client.call('inbox.list', { kinds: ['approval'] })).items[0]!;
  await f.client.call('inbox.resolve', { itemId: item.id, response: { optionId: 'reject' } });
  await waitFor(() => ends().length === 2, '答复后收到真实结束事件');
  await send('drop-replied');
  await waitFor(() => f.events(threadId).some(p => p.type === 'inbox.resolved' && p.by === 'provider'), '断线期间审批撤回');
  assert.deepEqual((await f.client.call('inbox.list', { kinds: ['approval'] })).items, []);
  assert.equal(f.app.orchestrator.getThread(threadId)?.status, 'running');
  await f.client.call('thread.stop', { threadId });
  await waitFor(() => ends().length === 3, '停止已重连的回合');
  await send('drop-unknown');
  await waitFor(() => ends().length === 4, '提供方未保存结果');
  assert.deepEqual(ends(), ['completed', 'completed', 'stopped', 'error']);
  assert.equal(f.traffic().filter(r => r.path.endsWith('/prompt')).length, 4);
});

it('FR-PRV-16 拒绝改写监听地址、带凭据或连接外部服务的启动计划，不创建线程', async t => {
  const f = await fixture(t);
  for (const args of [['serve', '--port=3088'], ['--host', 'localhost'], ['--log-level', 'serve'], ['--attach'], ['--token=placeholder']]) {
    await assert.rejects(f.client.call('thread.create', { driverId: 'opencode', command: ['opencode', ...args], cwd: f.cwd }),
      { code: 'invalid_params' }, args.join(' '));
  }
  assert.deepEqual(f.app.orchestrator.listThreads(true), []);
  assert.deepEqual(f.traffic(), []);
});
