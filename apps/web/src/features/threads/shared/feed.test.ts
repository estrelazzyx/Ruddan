import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ThreadEvent, TransportEvent } from '../../../lib/transport.ts';
import { mergeEvents, subscribeFeed } from './feed.ts';

function row(seq: number, text = String(seq)): ThreadEvent {
  return { threadId: 't', seq, at: seq, payload: { type: 'text.delta', text } };
}

test('FR-RMT-20 旧页和实时增量任意顺序到达，交叠按序号去重，保留最后到达的副本', () => {
  const first = [row(3), row(4)];
  const older = [row(1), row(2)];
  const newer = [row(5), row(6)];
  const all = [1, 2, 3, 4, 5, 6].map(n => row(n));
  assert.deepEqual(mergeEvents(mergeEvents(first, newer), older), all);
  assert.deepEqual(mergeEvents(mergeEvents(first, older), newer), all);
  assert.deepEqual(mergeEvents(first, [row(5), row(3), row(2), row(3, '新')]), [row(2), row(3, '新'), row(4), row(5)]);
  assert.deepEqual(mergeEvents([], [row(7), row(5), row(7)]), [row(5), row(7)]);
  assert.deepEqual(mergeEvents(first, [row(4), row(5)]), [row(3), row(4), row(5)]);
  assert.equal(mergeEvents(first, []), first);
  assert.deepEqual(first, [row(3), row(4)]);
});

test('FR-RMT-20 10001 条积压分 21 页一次性追平，随后实时消息可见，切走不再更新', async () => {
  let emit!: (event: TransportEvent) => void;
  const calls: (number | string)[] = [];
  let events: ThreadEvent[] = [];
  const stop = subscribeFeed({ subscribe(handler) {
    emit = handler;
    return () => { emit = () => {}; };
  } }, 't', batch => {
    calls.push(batch.length);
    events = mergeEvents(events, batch);
  }, state => calls.push(state));
  const send = (seq: number) => emit({ type: 'thread.event', ...row(seq) });
  emit({ type: 'thread.sync', threadId: 't', state: 'syncing' });
  for (let i = 1; i <= 10001; i++) {
    send(i);
    if (i % 500 === 0) await Promise.resolve();
  }
  emit({ type: 'thread.event', ...row(9), threadId: 'other' });
  emit({ type: 'thread.sync', threadId: 'other', state: 'failed' });
  emit({ type: 'thread.sync', threadId: 't', state: 'live' });
  assert.deepEqual(calls, ['syncing', 10001, 'live']);
  assert.equal(events.length, 10001);
  assert.ok(events.every((event, index) => event.threadId === 't' && event.seq === index + 1));
  send(10002);
  await Promise.resolve();
  assert.equal(events.at(-1)?.seq, 10002);
  send(10003);
  emit({ type: 'thread.sync', threadId: 't', state: 'offline' });
  assert.deepEqual(calls.slice(-3), [1, 1, 'offline']);
  send(10004);
  stop();
  send(10005);
  await Promise.resolve();
  assert.equal(events.length, 10003);
});

test('FR-RMT-20 慢连接定期公布进度，补齐失败时先保留已收消息，切走清空定时器', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let emit!: (event: TransportEvent) => void;
  const calls: (number | string)[] = [];
  const stop = subscribeFeed({ subscribe(handler) {
    emit = handler;
    return () => { emit = () => {}; };
  } }, 't', batch => calls.push(...batch.map(event => event.seq)), state => calls.push(state));
  const sync = (state: 'syncing' | 'failed') => emit({ type: 'thread.sync', threadId: 't', state });
  const send = (seq: number) => emit({ type: 'thread.event', ...row(seq) });
  sync('syncing');
  send(1);
  t.mock.timers.tick(200);
  send(2);
  assert.deepEqual(calls, ['syncing']);
  t.mock.timers.tick(50);
  assert.deepEqual(calls, ['syncing', 1, 2]);
  send(3);
  sync('failed');
  sync('syncing');
  send(4);
  stop();
  t.mock.timers.tick(1000);
  assert.deepEqual(calls, ['syncing', 1, 2, 3, 'failed', 'syncing']);
});
