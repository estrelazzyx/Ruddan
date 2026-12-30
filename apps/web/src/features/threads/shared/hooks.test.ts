// FR-RMT-16。用实际 React 组件复用同一组 hook，观察 effect 首次执行前和异步结果返回后的值。
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { TransportProviderContext } from '../../../app/transportContext.ts';
import { TransportError, type Transport, type TransportEvent } from '../../../lib/transport.ts';
import { useThreadFeed, useTransportCall } from './hooks.ts';

function host(environmentId: string) {
  const listeners = new Set<(event: TransportEvent) => void>();
  const calls: string[] = [];
  const watches: number[] = [];
  const snoozed: boolean[] = [];
  const client = {
    environmentId, session: { id: 'access-' + environmentId, kind: 'device', scopes: ['env:read', 'thread:read'], guestThreadId: null as string | null }, offline: false,
    pending: null as Promise<void> | null, calls, watches, snoozed,
    subscribe(fn: (event: TransportEvent) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    reconnect() {
      client.offline = false;
      for (const fn of listeners) fn({ type: 'connection.health', state: 'online', detail: null });
    },
    watchThread(_threadId: string, seq: number) {
      watches.push(seq);
      return () => {};
    },
    async call(method: string, params: { threadId: string; includeSnoozed?: boolean }) {
      calls.push(method);
      if (client.offline) throw new TransportError('offline', 'offline');
      if (client.pending) await client.pending;
      if (method === 'inbox.list') {
        snoozed.push(!!params.includeSnoozed);
        return { items: [] };
      }
      if (method === 'thread.get') return { thread: { title: environmentId + '/' + params.threadId } };
      assert.equal(method, 'thread.history');
      return { events: [{ threadId: params.threadId, seq: 1, at: 1, payload: { type: 'text.delta', text: environmentId } }] };
    },
  };
  return client;
}

interface Props { id?: string; seq?: number | null; snoozed?: boolean; enabled?: boolean }

// 组件不创建 DOM 节点。只需给 React 提供一个可绑定事件的容器，所有替身在本用例结束时还原。
function harness(t: TestContext) {
  const doc = Object.assign(new EventTarget(), { nodeType: 9, documentElement: { nodeName: 'HTML' }, activeElement: null });
  const win = { document: doc, HTMLIFrameElement: class {} };
  Object.assign(doc, { defaultView: win });
  const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', nodeName: 'DIV', ownerDocument: doc });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ window: win, IS_REACT_ACT_ENVIRONMENT: true })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const root = createRoot(container as unknown as HTMLElement);
  t.after(async () => {
    try { await act(async () => { root.unmount(); }); }
    finally {
      for (const [key, original] of originals) {
        if (original) Object.defineProperty(globalThis, key, original);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
  const frames: { title?: string; text?: string; error?: string }[] = [];
  let reload!: () => void;
  function Probe({ id = 'same', seq = 1, snoozed = false, enabled = true }: Props) {
    const summary = useTransportCall('thread.get', { threadId: id }, [id], enabled);
    const inbox = useTransportCall('inbox.list', { includeSnoozed: snoozed }, [], enabled);
    const feed = useThreadFeed(id, seq ?? undefined);
    const event = feed.events[0]?.payload;
    frames.push({ title: summary.data?.thread.title, error: summary.error?.code,
      text: event?.type === 'text.delta' ? event.text : undefined });
    reload = () => { summary.reload(); inbox.reload(); };
    return null;
  }
  return {
    frames,
    reload: () => act(async () => reload()),
    async render(client: ReturnType<typeof host>, props: Props = {}) {
      frames.length = 0;
      await act(async () => {
        root.render(createElement(TransportProviderContext.Provider, { value: client as unknown as Transport },
          createElement(Probe, props)));
      });
    },
  };
}

test('同名线程切换来源或会话时第一帧即隐藏旧摘要和正文，离线不回退到旧来源', async t => {
  const view = harness(t);
  const a = host('A'), b = host('B');
  await view.render(a);
  assert.equal(view.frames.at(-1)?.title, 'A/same');
  assert.equal(view.frames.at(-1)?.text, 'A');
  a.offline = true;
  await view.reload();
  assert.deepEqual(view.frames.at(-1), { title: 'A/same', text: 'A', error: 'offline' });
  b.offline = true;
  await view.render(b, { seq: 9 });
  assert.ok(view.frames.length && view.frames.every(frame => !frame.title && !frame.text));
  assert.equal(view.frames.at(-1)?.error, 'offline');
  await act(async () => b.reconnect());
  assert.equal(view.frames.at(-1)?.title, 'B/same');
  assert.equal(view.frames.at(-1)?.text, 'B');
  assert.deepEqual(b.watches, [9, 9]);
  b.session = { ...b.session, id: 'new-session' };
  b.offline = true;
  await view.render(b, { seq: 11 });
  assert.ok(view.frames.length && view.frames.every(frame => !frame.title && !frame.text));
  assert.equal(view.frames.at(-1)?.error, 'offline');
});

test('参数换引用和实时序号推进不重读，重新发起读取时使用当前参数和游标', async t => {
  const view = harness(t);
  const a = host('A');
  await view.render(a, { seq: null });
  assert.deepEqual(a.watches, []);
  await view.render(a, { seq: 4 });
  await view.render(a, { seq: 15, snoozed: true });
  assert.deepEqual(a.calls, ['thread.get', 'inbox.list', 'thread.history']);
  assert.deepEqual(a.watches, [4]);
  await view.reload();
  assert.deepEqual(a.snoozed, [false, true]);
  await view.render(a, { id: 'next', seq: 17, snoozed: true });
  assert.ok(!view.frames[0]?.title && !view.frames[0]?.text);
  assert.equal(view.frames.at(-1)?.title, 'A/next');
  assert.deepEqual(a.watches, [4, 17]);
  await view.render(a, { id: 'next', seq: null, enabled: false });
  assert.ok(view.frames.every(frame => !frame.title && !frame.text));
});

test('上一连接迟到的成功读取不能覆盖当前连接，连接对象改变也要重新读取', async t => {
  const view = harness(t);
  const a = host('A'), b = host('B');
  let finish!: () => void;
  a.pending = new Promise<void>(resolve => { finish = resolve; });
  await view.render(a);
  await view.render(b);
  await act(async () => finish());
  assert.deepEqual(view.frames.at(-1), { title: 'B/same', text: 'B', error: undefined });
  const replacement = host('B');
  replacement.offline = true;
  await view.render(replacement);
  assert.ok(view.frames.length && view.frames.every(frame => !frame.title && !frame.text));
});

test('同一会话的读取权限被收窄，不能把原摘要或事件当作离线缓存', async t => {
  const view = harness(t);
  const a = host('A');
  await view.render(a);
  a.session.scopes = ['thread:read', 'env:read'];
  await view.render(a);
  assert.equal(a.calls.length, 3, '权限顺序变化不应额外读取');
  a.session.scopes = ['env:read'];
  a.offline = true;
  await view.render(a);
  assert.ok(view.frames.length && view.frames.every(frame => !frame.title && !frame.text));
  assert.equal(view.frames.at(-1)?.error, 'offline');
});

test('访客授权范围变化时，不能展示之前授权的线程数据', async t => {
  const view = harness(t);
  const a = host('A');
  a.session.kind = 'guest';
  a.session.guestThreadId = 'same';
  await view.render(a);
  a.session.guestThreadId = 'other';
  a.offline = true;
  await view.render(a);
  assert.ok(view.frames.length && view.frames.every(frame => !frame.title && !frame.text));
  assert.equal(view.frames.at(-1)?.error, 'offline');
});
