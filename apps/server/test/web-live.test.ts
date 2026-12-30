import { connectTerminalHost, terminalHostPaths } from '@marina/terminal-host';
import { makeRepo } from '../src/workspace/test-helpers.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it } from 'node:test';
import { createApp } from '../src/app.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import type { TransportEvent } from '../../web/src/lib/transport.ts';

/** 这份测试要起真实的伪终端与子进程；全量并发跑时机器可能很忙，所以等得比默认久一些。 */
const settled = (predicate: () => boolean, what: string): Promise<void> => waitFor(predicate, what, 20_000);

it('Web 实际传输：会话握手、流式文本、审批/拒绝与刷新后历史', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'marina-web-live-'));
  const fake = new FakeAdapter();
  const app = createApp({ dataDir: dir, adapters: new Map([['fake', fake]]), knownBinaries: [] });
  const { url } = await app.listen(0);
  const transport = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  const events: TransportEvent[] = [];
  const stop = transport.subscribe((event) => events.push(event));
  let unwatch = () => {};
  try {
    const env = await transport.call('env.status', {});
    assert.equal(env.environmentId, app.getStatus().environmentId);
    assert.equal((await transport.call('thread.list', {})).threads.length, 0, '不混入演示线程');
    assert.deepEqual((await transport.call('provider.adapters', {})).adapters.map((adapter) => adapter.id), ['fake']);
    const { thread } = await transport.call('thread.create', {
      commandId: 'new-1', mode: 'supervised', driverId: 'fake', command: [process.execPath], cwd: dir,
    });
    assert.equal(thread.driverId, 'fake');
    unwatch = transport.watchThread!(thread.id);
    await transport.call('thread.send', { threadId: thread.id, text: '真实链路', clientMessageId: 'm1' });
    await waitFor(() => events.some((event) => event.type === 'thread.event' && event.payload.type === 'text.delta' && event.payload.text === '真实链路'), '流式文本');
    await transport.call('thread.send', { threadId: thread.id, text: 'ask-permission', clientMessageId: 'm2' });
    const inbox = await transport.call('inbox.list', {});
    const item = inbox.items[0]!;
    assert.equal(item.kind, 'approval');
    assert.equal(item.requestId, 'req-1-1');
    await transport.call('inbox.resolve', { itemId: item.id, response: { optionId: 'deny' } });
    const history = await transport.call('thread.history', { threadId: thread.id });
    assert.ok(history.events.some((event) => event.payload.type === 'inbox.resolved' && event.payload.resolution.optionId === 'deny'));
    assert.equal((await transport.call('inbox.list', {})).items.length, 0);
    // 切换运行模式已经接入；假适配器声明支持四档。它做不到即时切换，而这一轮还在进行（答复之后智能体接着干活），
    // 所以不打断：如实告诉用户，这一轮结束后自动重启。
    const switched = await transport.call('thread.setMode', { threadId: thread.id, mode: 'fullAccess' });
    assert.equal(switched.mode, 'fullAccess');
    assert.ok(switched.warning !== null && switched.warning.includes('这一轮结束后'), '如实告诉用户什么时候重启');
    assert.equal(fake.sessions[0]?.received.at(-1), 'respond:req-1-1:deny');
    assert.equal(transport.supports?.('thread.setMode'), true);
    assert.equal(transport.supports?.('git.push'), true, '服务端已接入推送');
  } finally { unwatch(); stop(); transport.dispose(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('Web 实际终端：快照、原始按键不补回车、Ctrl-C 与输出通道', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'marina-web-pty-'));
  const app = createApp({ dataDir: dir, knownBinaries: [] });
  const { url } = await app.listen(0);
  const transport = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  let text = '';
  const stop = transport.subscribe((event) => {
    if (event.type !== 'terminal.output') return;
    if (event.reset) text = '';
    text += Buffer.from(event.dataBase64, 'base64').toString();
  });
  let unwatch = () => {};
  try {
    const { thread } = await transport.call('thread.create', {
      commandId: 'new-pty', mode: 'supervised', driverId: 'pty',
      command: [process.execPath, join(import.meta.dirname, 'fixtures', 'fake-agent.mjs')], cwd: dir,
    });
    unwatch = transport.watchThread!(thread.id);
    await transport.call('thread.send', { threadId: thread.id, text: 'echo first', clientMessageId: 'm1' });
    await transport.call('terminal.open', { threadId: thread.id, session: 'agent' });
    await settled(() => text.includes('[turn-end]'), '第一轮输出');
    text = '';
    await transport.call('terminal.input', { threadId: thread.id, session: 'agent', data: 'echo par' });
    await transport.call('terminal.input', { threadId: thread.id, session: 'agent', data: 'tial\r' });
    await settled(() => text.includes('partial\r\n[turn-end]'), '逐键输入合成一行，未被添加额外回车');
    assert.ok(!text.includes('unknown:'), text);
    await transport.call('terminal.input', { threadId: thread.id, session: 'agent', data: '\x03' });
    await settled(() => text.includes('[interrupted]'), 'Ctrl-C');
    await transport.call('thread.send', { threadId: thread.id, text: 'exit 0', clientMessageId: 'exit' });
    await settled(() => !app.runner.has(thread.id), '原会话退出');
    await transport.call('thread.send', { threadId: thread.id, text: 'echo restarted', clientMessageId: 'restart' });
    await settled(() => text.includes('restarted\r\n[turn-end]'), '同一线程重启后输出序号继续增长');
    assert.deepEqual(thread.provider.capabilities.permissionModes, [], '终端不伪造监督能力');
    assert.equal(transport.supportsTerminal('user'), true);
  } finally {
    unwatch(); stop(); transport.dispose(); await app.close();
    const host = await connectTerminalHost({ paths: terminalHostPaths(dir) }).catch(() => null);
    await host?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('Web 实际重连：断线不排队写入，重新握手后按游标补拉，不重发消息', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'marina-web-reconnect-'));
  const fake = new FakeAdapter();
  const app = createApp({ dataDir: dir, adapters: new Map([['fake', fake]]), knownBinaries: [] });
  const { url } = await app.listen(0);
  const sockets: WebSocket[] = [];
  const transport = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc', socketFactory: (address) => {
    const socket = new WebSocket(address); sockets.push(socket); return socket;
  } });
  let state = '';
  const texts: string[] = [];
  const stop = transport.subscribe((event) => {
    if (event.type === 'connection.health') state = event.state;
    if (event.type === 'thread.event' && event.payload.type === 'text.delta') texts.push(event.payload.text);
  });
  let unwatch = () => {};
  try {
    const { thread } = await transport.call('thread.create', {
      commandId: 'new-reconnect', mode: 'supervised', driverId: 'fake', command: [process.execPath], cwd: dir,
    });
    unwatch = transport.watchThread!(thread.id);
    await transport.call('thread.send', { threadId: thread.id, text: '一次', clientMessageId: 'm1' });
    await waitFor(() => texts.includes('一次'), '初始事件');
    // 首次重连的退避可能为 0 ms，轮询会漏掉断线窗口。提前订阅，直接在断线后验证写入行为。
    await new Promise<void>((resolve, reject) => {
      const off = transport.subscribe(event => {
        if (event.type !== 'connection.health' || event.state !== 'reconnecting') return;
        clearTimeout(timeout);
        off();
        resolve();
      });
      const timeout = setTimeout(() => { off(); reject(new Error('等不到断线通知')); }, 5000);
      sockets[0]!.close();
    });
    await assert.rejects(transport.call('thread.send', { threadId: thread.id, text: '不要发送', clientMessageId: 'offline' }), { code: 'offline' });
    app.orchestrator.recordProviderEvent(thread.id, { type: 'text.delta', text: '补回这条' });
    await waitFor(() => state === 'online' && texts.includes('补回这条'), '重连补拉');
    assert.deepEqual(texts, ['一次', '补回这条']);
    assert.deepEqual(fake.sessions[0]?.received, ['write:一次']);
    assert.ok(sockets.length >= 2);
  } finally { unwatch(); stop(); transport.dispose(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('Web 项目线程：新工作树、稍后处理、设置和会话标识跨服务重启保留，不重发旧消息', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'marina-web-project-'));
  const repo = makeRepo(dir, 'project with spaces');
  const fake = new FakeAdapter();
  const adapter = { id: fake.id, capabilities: { ...fake.capabilities, supportsResume: true, supportsModelSelection: true }, startSession: fake.startSession.bind(fake) };
  const start = async () => {
    const app = createApp({ dataDir: join(dir, 'data'), adapters: new Map([['fake', adapter]]), knownBinaries: [] });
    const { url } = await app.listen(0);
    const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    return { client, stop: async () => { client.dispose(); await app.close(); } };
  };
  let service = await start();
  try {
    const { client } = service;
    const patch = { defaultMode: 'autoAcceptEdits' as const, idleReclaimMs: 900000, newThreadsUseWorktree: true };
    let confirmToken = '';
    await assert.rejects(client.call('settings.update', { patch }), (error) => {
      const issue = error as { code: string; data: { confirmToken: string } };
      assert.equal(issue.code, 'confirmation_required');
      confirmToken = issue.data.confirmToken;
      return true;
    });
    assert.equal((await client.call('settings.get', {})).settings.defaultMode, 'supervised');
    await client.call('settings.update', { patch, confirmToken });
    const input = { commandId: 'project-1', model: 'test-model', projectRoot: repo, driverId: 'fake', command: [process.execPath], worktree: 'new' as const };
    const { thread } = await client.call('thread.create', input);
    assert.equal((await client.call('thread.create', input)).thread.id, thread.id);
    assert.equal(thread.projectId, realpathSync(repo));
    assert.equal(thread.mode, patch.defaultMode);
    assert.equal(thread.workspace, 'worktree');
    assert.notEqual(thread.cwd, thread.projectId);
    await client.call('thread.send', { threadId: thread.id, text: '第一轮', clientMessageId: 'first' });
    await settled(() => Boolean(fake.sessions[0]?.received.length), '工作树中运行');
    assert.equal(fake.sessions[0]?.input.cwd, thread.cwd);
    assert.equal(fake.sessions[0]?.input.model, 'test-model');
    fake.sessions[0]!.report({ type: 'session.ready', sessionId: 'project-session' });
    const review = (await client.call('inbox.list', {})).items.find((entry) => entry.threadId === thread.id);
    assert.ok(review);
    const until = Date.now() + 60000;
    await client.call('inbox.snooze', { itemId: review.id, until });
    assert.equal((await client.call('inbox.list', {})).items.length, 0);
    await service.stop();
    service = await start();
    const next = service.client;
    const config = (await next.call('settings.get', {})).settings;
    assert.equal(config.idleReclaimMs, patch.idleReclaimMs);
    assert.equal(config.newThreadsUseWorktree, true);
    assert.equal((await next.call('project.list', {})).projects[0]?.root, thread.projectId);
    const listing = await next.call('inbox.list', { includeSnoozed: true });
    assert.equal(listing.items[0]?.snoozedUntil, until);
    assert.equal(listing.summary.total, 0);
    await next.call('inbox.unsnooze', { itemId: review.id });
    assert.equal((await next.call('inbox.list', {})).items[0]?.id, review.id);
    await next.call('thread.send', { threadId: thread.id, text: '继续', clientMessageId: 'second' });
    await settled(() => Boolean(fake.sessions[1]?.received.length), '重启后输入');
    assert.equal(fake.sessions[1]?.input.resumeSessionId, 'project-session');
    assert.equal(fake.sessions[1]?.input.model, 'test-model');
    assert.deepEqual(fake.sessions.map((session) => session.received), [['write:第一轮'], ['write:继续']]);
  } finally {
    await service.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('Web 追问：从摘要游标继续，取消排队不会归档或在下一轮重发', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'marina-web-queue-'));
  const fake = new FakeAdapter();
  const app = createApp({ dataDir: dir, adapters: new Map([['fake', fake]]), knownBinaries: [] });
  const { url } = await app.listen(0);
  const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  try {
    const { thread } = await client.call('thread.create', { driverId: 'fake', command: [process.execPath], cwd: dir });
    const threadId = thread.id;
    await client.call('thread.send', { threadId, text: 'hang', clientMessageId: 'initial' });
    for (let i = 0; i < 230; i++) app.orchestrator.recordProviderEvent(threadId, { type: 'text.delta', text: String(i) });
    const read = async () => (await client.call('thread.get', { threadId })).thread;
    const cursor = (await read()).lastSeq;
    const events: number[] = [];
    client.subscribe((event) => { if (event.type === 'thread.event') events.push(event.seq); });
    const message = { threadId, text: '留到下一轮', clientMessageId: 'queue-1', followUp: 'queue' as const };
    await client.call('thread.send', message);
    const unsubscribe = client.watchThread!(threadId, cursor);
    const { events: tail } = await client.call('thread.history', { threadId, fromSeq: cursor - 199, limit: 200 });
    assert.equal(tail.length, 200);
    assert.equal(tail.at(-1)?.seq, cursor);
    await client.call('thread.send', message);
    assert.equal((await read()).pendingFollowUps, 1);
    await client.call('thread.followUp.cancel', { threadId });
    assert.equal((await read()).pendingFollowUps, 0);
    fake.sessions[0]?.finishTurn();
    const end = await read();
    await settled(() => events.at(-1) === end.lastSeq, '补齐快照之后的新事件');
    assert.deepEqual(events, Array.from({ length: end.lastSeq - cursor }, (_, i) => cursor + i + 1));
    assert.deepEqual(fake.sessions[0]?.received, ['write:hang']);
    assert.equal(end.isArchived, false);
    const history = await client.call('thread.history', { threadId, fromSeq: cursor + 1 });
    assert.ok(history.events.some(({payload}) => payload.type === 'message.delivery' && payload.messageId === 'queue-1' && payload.detail?.includes('已取消排队')));
    unsubscribe();
  } finally { client.dispose(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('FR-THR-05 真实 RPC 将选定线程和文件交给驱动，历史只保留原文和元数据', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'marina-compose-'));
  const fake = new FakeAdapter();
  const adapter = { id: fake.id, capabilities: { ...fake.capabilities, supportsTurnModel: true }, startSession: fake.startSession.bind(fake) };
  const app = createApp({ dataDir: dir, adapters: new Map([['fake', adapter]]), knownBinaries: [] });
  const { url } = await app.listen(0);
  const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  try {
    const create = async (title: string) => (await client.call('thread.create', { title, driverId: 'fake', command: [process.execPath], cwd: dir })).thread.id;
    const source = await create('设计讨论');
    const threadId = await create('实施');
    await client.call('thread.send', { threadId: source, text: '采用蓝色' });
    const message = { threadId, text: '照此实现', model: 'test-model', mentions: [source], clientMessageId: 'rich',
      files: [{ name: 'notes.txt', base64: Buffer.from('圆角按钮').toString('base64') },
        { name: 'icon.png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }] };
    await client.call('thread.send', message);
    await client.call('thread.send', message);
    const received = fake.sessions[1]!;
    assert.equal(received.input.model, 'test-model');
    assert.equal((await client.call('thread.get', { threadId })).thread.model, 'test-model');
    assert.equal(received.received.length, 1);
    assert.match(received.received[0]!, /圆角按钮/);
    assert.match(received.received[0]!, /采用蓝色/);
    assert.deepEqual(received.images, [{ mediaType: 'image/png', data: message.files[1]!.base64 }]);
    const events = (await client.call('thread.history', { threadId })).events;
    const user = events.find(e => e.payload.type === 'user.message')?.payload;
    assert.ok(user?.type === 'user.message');
    assert.equal(user.text, message.text);
    assert.equal(user.mentions?.[0]?.title, '设计讨论');
    assert.equal(user.attachments?.[1]?.delivery, 'image');
    assert.doesNotMatch(JSON.stringify(user), /圆角按钮|采用蓝色|iVBOR/);
    await assert.rejects(client.call('thread.send', { threadId, text: '引用自身', mentions: [threadId] }));
    await assert.rejects(client.call('thread.send', { threadId, text: '错误编码', files: [{ name: 'x', base64: '!!!' }] }));
    assert.equal(received.received.length, 1);
  } finally { client.dispose(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
});
