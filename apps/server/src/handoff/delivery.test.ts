import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Db } from '../db.ts';
import {
  MessageDelivery,
  decideChatSend,
  decideResend,
  isSafeToResend,
  nextDeliveryState,
} from './delivery.ts';
import type { DeliveryEvent, DeliveryState } from './delivery.ts';

const EVENTS: DeliveryEvent[] = [
  'accepted',
  'written',
  'acknowledged',
  'turn-observed',
  'write-failed',
  'session-exited',
  'server-restarted',
];

function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'marina-delivery-'));
  const file = join(dir, 'marina.db');
  let db = new Db(file);
  let now = 1000;
  let delivery = new MessageDelivery({ db, now: () => now });
  return {
    delivery: (): MessageDelivery => delivery,
    advance: (ms: number): void => {
      now += ms;
    },
    reopen: (): void => {
      db.close();
      db = new Db(file);
      delivery = new MessageDelivery({ db, now: () => now });
    },
    close: (): void => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('送达状态：重启后说不准有没有送到的，标成“未确认”，不冒重复发送的风险（6.3.3）', () => {
  it('还没写出去的：写了算 sent，确认或开始回合一律算 delivered，写失败或会话退出算没送到', () => {
    assert.equal(nextDeliveryState('pending', 'written'), 'sent');
    assert.equal(nextDeliveryState('pending', 'acknowledged'), 'delivered');
    assert.equal(nextDeliveryState('pending', 'turn-observed'), 'delivered');
    assert.equal(nextDeliveryState('pending', 'write-failed'), 'failed');
    assert.equal(nextDeliveryState('pending', 'session-exited'), 'failed');
    assert.equal(nextDeliveryState('pending', 'server-restarted'), 'failed');
    assert.equal(nextDeliveryState('pending', 'accepted'), 'pending');
  });

  it('已经写进去、但还没看到被消费的：拿到证据算 delivered，会话退出或重启后算未确认', () => {
    assert.equal(nextDeliveryState('sent', 'acknowledged'), 'delivered');
    assert.equal(nextDeliveryState('sent', 'turn-observed'), 'delivered');
    assert.equal(nextDeliveryState('sent', 'write-failed'), 'failed');
    assert.equal(nextDeliveryState('sent', 'session-exited'), 'unconfirmed');
    assert.equal(nextDeliveryState('sent', 'server-restarted'), 'unconfirmed');
    assert.equal(nextDeliveryState('sent', 'written'), 'sent');
    assert.equal(nextDeliveryState('sent', 'accepted'), 'sent');
  });

  it('状态只往前走，不回退：终态和未确认都不会被后面的事拉回去', () => {
    for (const event of EVENTS) {
      assert.equal(nextDeliveryState('delivered', event), 'delivered');
      assert.equal(nextDeliveryState('failed', event), 'failed');
    }
    assert.equal(nextDeliveryState('unconfirmed', 'acknowledged'), 'delivered', '之后拿到证据还可以改正');
    assert.equal(nextDeliveryState('unconfirmed', 'turn-observed'), 'delivered');
    for (const event of ['accepted', 'written', 'write-failed', 'session-exited', 'server-restarted'] as DeliveryEvent[]) {
      assert.equal(nextDeliveryState('unconfirmed', event), 'unconfirmed', `${event} 不能把未确认拉回去`);
    }
  });

  it('只有一个执行者能把同一条消息领走去发送；领过之后重试也不会再发一遍', (t) => {
    const h = boot();
    t.after(h.close);
    const delivery = h.delivery();
    assert.equal(delivery.claimForSend('t1', 'm1'), false, '还没登记过的消息不能发');

    assert.equal(delivery.record('t1', 'm1', 'accepted'), 'pending');
    assert.equal(delivery.claimForSend('t1', 'm1'), true);
    assert.equal(delivery.claimForSend('t1', 'm1'), false, '第二个执行者领不到');
    assert.equal(delivery.record('t1', 'm1', 'accepted'), 'sent', '同一个消息标识重试，状态不回退');
    assert.equal(delivery.record('t1', 'm1', 'written'), 'sent');
    assert.equal(delivery.record('t1', 'm1', 'acknowledged'), 'delivered');
    assert.equal(delivery.claimForSend('t1', 'm1'), false);
    assert.equal(delivery.claimForSend('t1', 'm2'), false);
  });

  it('没登记过的消息，别的事一律忽略', (t) => {
    const h = boot();
    t.after(h.close);
    const delivery = h.delivery();
    assert.equal(delivery.record('t1', 'm1', 'written'), null);
    assert.equal(delivery.state('t1', 'm1'), null);
    h.advance(5);
    assert.equal(delivery.record('t1', 'm1', 'accepted'), 'pending');
    assert.deepEqual(delivery.list('t1'), [{ threadId: 't1', messageId: 'm1', state: 'pending', updatedAt: 1005 }]);
  });

  it('写失败后确定没送到，可以直接重发；说不准的交给用户决定；在路上的等着', (t) => {
    const h = boot();
    t.after(h.close);
    const delivery = h.delivery();
    delivery.record('t1', 'm1', 'accepted');
    delivery.claimForSend('t1', 'm1');
    assert.equal(delivery.record('t1', 'm1', 'write-failed'), 'failed');

    assert.equal(isSafeToResend('failed'), true);
    for (const state of ['pending', 'sent', 'delivered', 'unconfirmed'] as DeliveryState[]) {
      assert.equal(isSafeToResend(state), false, `${state} 不能直接重发`);
    }
    assert.deepEqual(decideResend('failed'), { action: 'resend' });
    assert.deepEqual(decideResend('unconfirmed'), { action: 'ask-user' });
    assert.deepEqual(decideResend('sent'), { action: 'wait' });
    assert.deepEqual(decideResend('pending'), { action: 'wait' });
    assert.deepEqual(decideResend('delivered'), { action: 'none' });
  });

  it('重启后：没写出去的算没送到；写了但没看到被消费的标成未确认，之后也不会被再发一遍', (t) => {
    const h = boot();
    t.after(h.close);
    const delivery = h.delivery();
    delivery.record('t1', 'm1', 'accepted');
    delivery.record('t1', 'm2', 'accepted');
    delivery.claimForSend('t1', 'm2');
    delivery.record('t1', 'm3', 'accepted');
    delivery.claimForSend('t1', 'm3');
    delivery.record('t1', 'm3', 'acknowledged');

    h.reopen();
    h.advance(50);
    const afterRestart = h.delivery();
    const recovered = afterRestart.recover();
    assert.deepEqual(
      recovered.failed.map((entry) => [entry.threadId, entry.messageId, entry.state]),
      [['t1', 'm1', 'failed']],
    );
    assert.deepEqual(
      recovered.unconfirmed.map((entry) => [entry.threadId, entry.messageId, entry.state]),
      [['t1', 'm2', 'unconfirmed']],
    );
    assert.equal(afterRestart.state('t1', 'm3'), 'delivered');
    assert.deepEqual(afterRestart.recover(), { failed: [], unconfirmed: [] }, '再恢复一次不会有新的结果');

    // 未确认的消息：重试、再次重启、会话退出都不会把它变回可发送的状态。
    assert.equal(afterRestart.claimForSend('t1', 'm2'), false);
    assert.equal(afterRestart.record('t1', 'm2', 'written'), 'unconfirmed');
    assert.equal(afterRestart.record('t1', 'm2', 'server-restarted'), 'unconfirmed');
    assert.equal(afterRestart.record('t1', 'm2', 'session-exited'), 'unconfirmed');
    assert.deepEqual(decideResend(afterRestart.state('t1', 'm2') ?? 'pending'), { action: 'ask-user' });
    // 之后拿到了它被消费的证据：改正为已送达。
    assert.equal(afterRestart.record('t1', 'm2', 'turn-observed'), 'delivered');

    assert.equal(afterRestart.claimForSend('t1', 'm1'), false, '没写出去的那条也不会被自动重发，由编排器告诉用户');
  });

  it('送达状态落库；关掉数据库再打开还在', (t) => {
    const h = boot();
    t.after(h.close);
    h.delivery().record('t1', 'm1', 'accepted');
    h.delivery().claimForSend('t1', 'm1');
    h.reopen();
    assert.equal(h.delivery().state('t1', 'm1'), 'sent');
    assert.equal(h.delivery().list('t1').length, 1);
    assert.equal(h.delivery().list().length, 1);
  });

  it('同一会话还在终端里运行时，聊天面不得抢发消息', () => {
    assert.deepEqual(decideChatSend({ terminalActive: true }), { action: 'queue', reason: 'terminal-active' });
    assert.deepEqual(decideChatSend({ terminalActive: false }), { action: 'send' });
  });
});
