import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ThreadEvent } from '@marina/contracts';
import { METHOD_META, type RpcNotification, type ServerNotification } from '@marina/contracts';
import { createDomainState } from './domain.ts';
import { createFakeClock } from './fake-clock.ts';
import { createMemoryLink, createMemoryRpcServer } from './memory-transport.ts';
import { createRpcClient } from './rpc.ts';
import { createScriptedPort, settle, threadEvent } from './testing.ts';
import { DEFAULT_NAMES, PortError, type ThreadEventLike } from './types.ts';
import { notificationType } from './wire.ts';

/** 契约里服务端会推的三类事件通知。契约改了名字，这里就编译不过。 */
const NOTIFICATION_TYPES = [
  'thread.event',
  'thread.changed',
  'inbox.changed',
] as const satisfies readonly ServerNotification['type'][];
/** 承载它们的统一通知方法名，同样由契约决定。 */
const EVENT_METHOD = 'event' as const satisfies Extract<RpcNotification, { params: ServerNotification }>['method'];

const v1 = (type: (typeof NOTIFICATION_TYPES)[number], rest: object): PortNotificationLike => ({
  method: EVENT_METHOD,
  params: { type, ...rest },
});
interface PortNotificationLike {
  method: string;
  params: unknown;
}

describe('契约 v1 的通知格式：{ method: "event", params: { type, ... } }', () => {
  it('通知类型从 params.type 读；旧的扁平写法也认；其他通知不算事件', () => {
    assert.equal(notificationType(v1('thread.event', threadEvent('A', 3)), DEFAULT_NAMES), 'thread.event');
    assert.equal(notificationType(v1('thread.changed', { threadId: 'A' }), DEFAULT_NAMES), 'thread.changed');
    assert.equal(
      notificationType(v1('inbox.changed', { revision: 2, added: [], removed: [], changed: [], at: 1 }), DEFAULT_NAMES),
      'inbox.changed',
    );
    // 旧写法：类型直接当方法名；以及不带 type 的线程事件。
    assert.equal(notificationType({ method: 'thread.changed', params: { threadId: 'A' } }, DEFAULT_NAMES), 'thread.changed');
    assert.equal(notificationType({ method: 'event', params: threadEvent('A', 3) }, DEFAULT_NAMES), 'thread.event');
    // 原始终端输出与 hello 不是事件通知。
    assert.equal(notificationType({ method: 'output', params: { threadId: 'A', seq: 1 } }, DEFAULT_NAMES), null);
    assert.equal(notificationType({ method: 'hello', params: {} }, DEFAULT_NAMES), null);
  });

  it('领域状态：thread.changed 与 inbox.changed 都触发重新拉取（合并成一次）', async () => {
    let threads = [{ id: 'A', updatedAt: 5, lastSeq: 5 }];
    const clock = createFakeClock();
    const p = createScriptedPort((method) => (method === 'thread.list' ? { threads } : { items: [] }));
    const domain = createDomainState({
      port: p.port,
      autoLoad: false,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    await domain.load();
    const before = p.calls.length;
    threads = [{ id: 'A', updatedAt: 6, lastSeq: 6 }];
    p.push({ type: 'inbox.changed', revision: 2, added: [], removed: [], changed: [], at: 1 });
    p.push({ type: 'thread.changed', threadId: 'A' });
    p.push({ type: 'thread.event', ...threadEvent('A', 6, 'thread.state') });
    assert.equal(clock.pending(), 1);
    await clock.advance(50);
    assert.equal(p.calls.length - before, 2);
    assert.equal(domain.threads()[0]?.updatedAt, 6);
    domain.dispose();
  });

  it('订阅引擎：thread.changed 没有序号，不会被当成缺了事件去补', async () => {
    const p = createScriptedPort((method) => (method === 'thread.subscribe' ? { events: [], hasMore: false } : {}));
    const domain = createDomainState({ port: p.port, autoLoad: false });
    domain.subscribe('A', () => {});
    await settle();
    assert.equal(domain.engine.isLive('A'), true);
    const before = p.calls.length;
    p.push({ type: 'thread.changed', threadId: 'A' });
    p.push({ type: 'inbox.changed', revision: 3, added: [], removed: [], changed: [], at: 1 });
    await settle();
    assert.equal(p.calls.length, before);
    assert.equal(domain.engine.failure('A'), null);
    domain.dispose();
  });

  it('RPC 错误把服务端的附加信息原样带出（confirmation_required 的 confirmToken）', async () => {
    const link = createMemoryLink();
    const server = createMemoryRpcServer(link.server);
    server.onRequest(() => {
      throw Object.assign(new Error('需要你确认'), {
        code: 'confirmation_required',
        data: { confirmToken: 'c-1' },
      });
    });
    const rpc = createRpcClient({ transport: link.client });
    link.client.onFrame(rpc.handleFrame);
    await link.client.open();
    const error = await rpc.request('settings.update', { patch: { networkAccess: true } }).catch(
      (cause: unknown) => cause,
    );
    assert.ok(error instanceof PortError);
    assert.equal(error.code, 'remote');
    assert.equal(error.remoteCode, 'confirmation_required');
    assert.deepEqual(error.data, { confirmToken: 'c-1' });
  });

  it('契约的 ThreadEvent 可以直接当运行时的事件用', () => {
    const event: ThreadEvent = { threadId: 't', seq: 1, at: 1, payload: { type: 'text.delta', text: '你好' } };
    const like: ThreadEventLike = event;
    assert.equal(like.seq, 1);
  });

  it('运行时用到的五个方法都在契约的方法表里', () => {
    for (const method of [
      DEFAULT_NAMES.subscribe,
      DEFAULT_NAMES.history,
      DEFAULT_NAMES.unsubscribe,
      DEFAULT_NAMES.listThreads,
      DEFAULT_NAMES.listInbox,
    ]) {
      assert.ok(Object.hasOwn(METHOD_META, method), `契约的方法表里没有 ${method}`);
    }
    assert.equal(DEFAULT_NAMES.threadEvent, EVENT_METHOD);
    assert.ok((NOTIFICATION_TYPES as readonly string[]).includes(DEFAULT_NAMES.threadChanged));
    assert.ok((NOTIFICATION_TYPES as readonly string[]).includes(DEFAULT_NAMES.inboxChanged));
  });
});
