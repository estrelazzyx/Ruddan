import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { it } from 'node:test';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { OutputBuffer } from '../src/output.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';
import { LOCAL_CONNECTION_SCOPES, type RpcNotification, type RpcResponse, type RpcResult, type ThreadEvent } from '@marina/contracts';

it('FR-RMT-20 / FR-THR-14：v1 WebSocket 握手、消息幂等、审批与续传', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'marina-v1-'));
  const adapter = new FakeAdapter();
  const app = createApp({ dataDir: dir, adapters: new Map([['fake', adapter]]), knownBinaries: [] });
  let ws: WebSocket | undefined;
  try {
    const address = await app.listen(0);
    ws = new WebSocket(`${address.url.replace('http:', 'ws:')}/rpc`);
    const frames: (RpcNotification | RpcResponse)[] = [];
    ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
    await once(ws, 'open');
    await waitFor(() => frames.some((frame) => 'method' in frame && frame.method === 'hello'), 'hello');
    const hello = frames.find((frame) => 'method' in frame && frame.method === 'hello');
    assert.ok(hello && 'method' in hello && hello.method === 'hello');
    assert.equal(hello.params.protocol, 1);
    assert.ok(hello.params.implemented.includes('thread.send'));
    assert.ok(hello.params.implemented.includes('session.revoke'), '配对与会话的方法已经接进来了');
    assert.ok(!hello.params.implemented.includes('workspace.create'), '没接入的不公布');
    assert.deepEqual(hello.params.scopes, [...LOCAL_CONNECTION_SCOPES], '本机连接持有全部作用域');
    assert.equal(hello.params.sessionId, null);
    let id = 0;
    const call = async (method: string, params: unknown): Promise<unknown> => {
      const requestId = ++id;
      ws!.send(JSON.stringify({ id: requestId, method, params }));
      await waitFor(() => frames.some((frame) => 'id' in frame && frame.id === requestId), method);
      const response = frames.find((frame) => 'id' in frame && frame.id === requestId) as RpcResponse;
      if ('error' in response) return response.error;
      return response.result;
    };
    const created = await call('thread.create', {
      driverId: 'fake', command: [process.execPath], cwd: dir, commandId: 'new',
    }) as RpcResult<'thread.create'>;
    const threadId = created.thread.id;
    assert.equal(created.thread.status, 'idle');
    assert.equal(created.thread.mode, 'supervised');
    assert.equal(created.thread.environmentId, app.getStatus().environmentId);
    assert.deepEqual(created.thread.provider.capabilities, adapter.capabilities);
    const initial = await call('thread.subscribe', { threadId, fromSeq: 1 }) as { events: ThreadEvent[] };
    assert.equal(initial.events[0]?.payload.type, 'thread.created');
    const message = { threadId, text: 'ask-permission', clientMessageId: 'one-message' };
    const first = await call('thread.send', message);
    assert.deepEqual(await call('thread.send', message), first);
    assert.deepEqual(adapter.sessions[0]?.received, ['write:ask-permission']);
    const inbox = await call('inbox.list', {}) as RpcResult<'inbox.list'>;
    assert.equal(inbox.summary.total, 1);
    assert.equal(inbox.items[0]?.threadTitle, created.thread.title);
    const itemId = inbox.items[0]!.id;
    assert.equal((await call('inbox.resolve', { itemId, response: { optionId: 'invented' } }) as { code: string }).code, 'invalid_params');
    assert.equal(app.orchestrator.openInboxItems().length, 1);
    assert.deepEqual(await call('inbox.resolve', { itemId, response: { optionId: 'allow' }, commandId: 'resolve' }), {
      accepted: true, commandId: 'resolve', warning: null,
    });
    // 切换运行模式已经接入：假适配器声明支持四档，所以切得过去（FR-PRM-08）。
    const switched = await call('thread.setMode', { threadId, mode: 'fullAccess' }) as { accepted: boolean; mode: string };
    assert.equal(switched.accepted, true);
    assert.equal(switched.mode, 'fullAccess');
    const history = await call('thread.history', { threadId }) as RpcResult<'thread.history'>;
    assert.equal(history.events.filter((event) => event.payload.type === 'user.message').length, 1);
    assert.ok(history.events.some((event) => event.payload.type === 'message.delivery' && event.payload.state === 'sent'));
    assert.ok(history.events.some((event) => event.payload.type === 'permission.request'));
    assert.ok(history.events.some((event) => event.payload.type === 'inbox.resolved' && event.payload.resolution.optionId === 'allow'));
    assert.ok(frames.some((frame) => 'method' in frame && frame.method === 'event' && frame.params.type === 'inbox.changed' && frame.params.added.includes(itemId)));
    assert.ok(history.events.some((event) => event.payload.type === 'thread.mode' && event.payload.mode === 'fullAccess'), '切换模式也是一条事件');
    app.orchestrator.recordProviderEvent(threadId, { type: 'output', data: Buffer.from('终端字节') });
    await waitFor(() => frames.some((frame) => 'method' in frame && frame.method === 'output'), '独立输出通道');
    const snapshot = await call('terminal.snapshot', { threadId }) as RpcResult<'terminal.snapshot'>;
    assert.equal(Buffer.from(snapshot.dataBase64, 'base64').toString(), '终端字节');
    assert.equal(app.orchestrator.getThread(threadId)?.lastSeq, history.events.at(-1)?.seq);
    const cursor = history.events.at(-1)!.seq;
    ws.close();
    await once(ws, 'close');
    app.orchestrator.recordProviderEvent(threadId, { type: 'text.delta', text: '离线期间' });
    const conn: Connection = { scopes: ['thread:read'], catchUp() {}, follow() {}, unfollow() { return true; } };
    const replay = await dispatch(app.ctx, conn, 'thread.subscribe', { threadId, fromSeq: cursor + 1 }) as RpcResult<'thread.subscribe'>;
    assert.deepEqual(replay.events.map((event) => event.payload), [{ type: 'text.delta', text: '离线期间' }]);
  } finally {
    ws?.terminate();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('§7.5：终端输出不落库、滚屏有上限、退出后缓冲失效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'marina-output-'));
  const app = createApp({ dataDir: dir, adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [] });
  try {
    const receipt = await app.orchestrator.execute({ type: 'thread.create', commandId: 'c', driverId: 'fake', command: [process.execPath], cwd: dir });
    assert.ok(receipt.ok && receipt.threadId);
    const threadId = receipt.threadId;
    const before = app.orchestrator.readEvents(threadId, 1, 100);
    const output: string[] = [];
    const stop = app.orchestrator.output.subscribe((chunk) => output.push(chunk.dataBase64));
    app.orchestrator.recordProviderEvent(threadId, { type: 'output', data: Buffer.from('你好') });
    assert.equal(Buffer.from(output[0]!, 'base64').toString(), '你好');
    assert.deepEqual(app.orchestrator.readEvents(threadId, 1, 100), before);
    stop();
    app.orchestrator.recordProviderEvent(threadId, { type: 'exited', exitCode: 0, signal: null });
    assert.equal(app.orchestrator.output.snapshot(threadId).dataBase64, '');
    const bounded = new OutputBuffer(4);
    bounded.append('t', Buffer.from('abcdef'), 1);
    assert.deepEqual(bounded.snapshot('t', 2), { dataBase64: Buffer.from('ef').toString('base64'), seq: 1, truncated: true });
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('FR-RMT-06：v1 写方法检查作用域；不支持的意图明确拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'marina-scopes-'));
  const app = createApp({ dataDir: dir, knownBinaries: [] });
  try {
    const conn: Connection = { scopes: ['thread:read'], catchUp() {}, follow() {}, unfollow() { return true; } };
    await assert.rejects(dispatch(app.ctx, conn, 'thread.send', {}), { code: 'permission_denied' });
    const result = await app.orchestrator.execute({ type: 'thread.create', commandId: 'c', driverId: 'pty', command: ['/bin/sh'], cwd: dir, mode: 'fullAccess' });
    assert.equal(!result.ok && result.error.code, 'unsupported');
    assert.equal(app.orchestrator.listThreads().length, 0);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
