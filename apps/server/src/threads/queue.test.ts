import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDb, scratch } from '../workspace/test-helpers.ts';
import { MessageQueue, type EnqueueResult, type FollowUpCapabilities, type QueuedMessage, type ThreadSituation } from './queue.ts';
import { THREADS_SCHEMA } from './schema.ts';

const IDLE: ThreadSituation = { busy: false, waiting: false };
const RUNNING: ThreadSituation = { busy: true, waiting: false };
const WAITING: ThreadSituation = { busy: false, waiting: true };
const CAN_STEER: FollowUpCapabilities = { steerWhileRunning: true };
const NO_STEER: FollowUpCapabilities = { steerWhileRunning: false };

interface Kit {
  dir: string;
  db: ReturnType<typeof openDb>;
  queue: MessageQueue;
  now(): number;
  /** 把现在的消息取出来，只留 [类型, 文本, 怎么送]。 */
  drain(situation: ThreadSituation, capabilities?: FollowUpCapabilities): [string, string, string][];
  put(kind: 'steer' | 'queue', text: string, messageKey: string, threadId?: string): QueuedMessage;
  cleanup(): void;
}

function setup(): Kit {
  const s = scratch('queue');
  const db = openDb(s.dir);
  db.ensureSchema('threads', THREADS_SCHEMA);
  let clock = 1000;
  const kit: Kit = {
    dir: s.dir,
    db,
    queue: new MessageQueue(db),
    now: () => clock,
    drain: (situation, capabilities = NO_STEER) =>
      kit.queue.drain('t1', situation, capabilities, kit.now()).map((item) => [item.kind, item.text, item.as]),
    put: (kind, text, messageKey, threadId = 't1') => {
      const result: EnqueueResult = kit.queue.enqueue({ threadId, kind, text, messageKey, at: kit.now() });
      assert.ok(result.ok, JSON.stringify(result));
      if (!result.ok) throw new Error('走不到这里');
      return result.message;
    },
    cleanup: () => void (kit.db.close(), s.cleanup()),
  };
  return kit;
}

const texts = (messages: QueuedMessage[]): string[] => messages.map((message) => message.text);

describe('追问队列（FR-THR-12、14；FR-WS-07）', () => {
  it('FR-THR-14 每条消息带幂等标识：同一个标识重复提交只入队一次，送出之后也不会重来', () => {
    const t = setup();
    try {
      const first = t.put('queue', '继续', 'm1');
      const again: EnqueueResult = t.queue.enqueue({ threadId: 't1', kind: 'queue', text: '继续（内容改了）', messageKey: 'm1', at: t.now() });
      assert.ok(again.ok && again.duplicate, JSON.stringify(again));
      if (again.ok) {
        assert.equal(again.message.id, first.id);
        assert.equal(again.message.text, '继续', '以最先入队的那条为准');
      }
      assert.equal(t.queue.pending('t1').length, 1);

      // 别的线程用同一个标识互不影响
      t.put('queue', '别的线程', 'm1', 't2');
      assert.deepEqual(texts(t.queue.pending('t2')), ['别的线程']);

      assert.deepEqual(t.drain(IDLE), [['queue', '继续', 'send']]);
      const resent: EnqueueResult = t.queue.enqueue({ threadId: 't1', kind: 'queue', text: '继续', messageKey: 'm1', at: t.now() });
      assert.ok(resent.ok && resent.duplicate);
      assert.deepEqual(t.queue.pending('t1'), [], '已经送过的消息不会重新入队');
      assert.equal(t.queue.lastDelivered('t1')?.messageKey, 'm1');
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-12 排队到下一回合：回合进行中不送，回合结束后按先后送，一次一条', () => {
    const t = setup();
    try {
      t.put('queue', '第一件', 'm1');
      t.put('queue', '第二件', 'm2');
      assert.deepEqual(t.drain(RUNNING), [], '回合进行中，排队的消息不送');
      assert.deepEqual(t.drain(RUNNING, CAN_STEER), []);
      assert.deepEqual(t.drain(WAITING), [], '等人回答时也不送');

      assert.deepEqual(t.drain(IDLE), [['queue', '第一件', 'send']], '空闲时送最早的一条，它开启下一个回合');
      assert.deepEqual(t.drain(RUNNING), [], '这个回合还在跑，第二条继续等');
      assert.deepEqual(t.drain(IDLE), [['queue', '第二件', 'send']]);
      assert.deepEqual(t.drain(IDLE), [], '没有积压了');
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-12 引导当前回合：能插话的提供方上立刻送；不能插话的退化为等回合结束', () => {
    const capable = setup();
    try {
      capable.put('steer', '先别动测试', 's1');
      capable.put('queue', '之后做这个', 'q1');
      capable.put('steer', '顺便看一下 README', 's2');
      assert.deepEqual(capable.drain(RUNNING, CAN_STEER), [
        ['steer', '先别动测试', 'send'],
        ['steer', '顺便看一下 README', 'send'],
      ]);
      assert.deepEqual(texts(capable.queue.pending('t1')), ['之后做这个'], '排队的不受影响');
      assert.deepEqual(capable.drain(RUNNING, CAN_STEER), [], '送过的引导不会重复送');
    } finally {
      capable.cleanup();
    }
    const incapable = setup();
    try {
      incapable.put('steer', '先别动测试', 's1');
      assert.deepEqual(incapable.drain(RUNNING, NO_STEER), [], '不能插话时，引导不会硬塞进正在跑的回合');
      assert.deepEqual(incapable.drain(IDLE), [['steer', '先别动测试', 'send']], '回合结束后作为一条普通输入送出');
    } finally {
      incapable.cleanup();
    }
  });

  it('FR-PRM-05 等人回答时输入的文字，是对那条请求的反馈；排队到下一回合的不受影响', () => {
    const t = setup();
    try {
      t.put('queue', '之后做这个', 'q1');
      t.put('steer', '不要删文件，换个办法', 's1');
      assert.deepEqual(t.drain(WAITING, CAN_STEER), [['steer', '不要删文件，换个办法', 'feedback']]);
      assert.deepEqual(texts(t.queue.pending('t1')), ['之后做这个']);
      assert.deepEqual(t.drain(WAITING, CAN_STEER), [], '请求已经有人答了，不再送');
      assert.deepEqual(t.drain(IDLE), [['queue', '之后做这个', 'send']]);
    } finally {
      t.cleanup();
    }
    const quiet = setup();
    try {
      quiet.put('queue', '之后做这个', 'q1');
      assert.deepEqual(quiet.drain(WAITING), [], '只有排队消息时，不会被当成对请求的回答');
    } finally {
      quiet.cleanup();
    }
  });

  it('FR-WS-07 检查点没存完之前什么都不放行，追问和排队都排在它后面', () => {
    const t = setup();
    try {
      t.put('steer', '先别动测试', 's1');
      t.put('queue', '之后做这个', 'q1');
      t.queue.hold('t1', 'checkpoint:7', '回合结束后的检查点', t.now());
      assert.equal(t.queue.held('t1'), true);
      assert.deepEqual(t.queue.holds('t1'), [{ holdId: 'checkpoint:7', reason: '回合结束后的检查点', createdAt: 1000 }]);
      assert.deepEqual(t.drain(IDLE), []);
      assert.deepEqual(t.drain(RUNNING, CAN_STEER), []);
      assert.deepEqual(t.drain(WAITING, CAN_STEER), []);

      assert.equal(t.queue.release('t1', 'checkpoint:7'), true);
      assert.equal(t.queue.release('t1', 'checkpoint:7'), false, '已经撤掉的闸门再撤一次如实返回');
      assert.equal(t.queue.held('t1'), false);
      assert.deepEqual(t.drain(IDLE), [['steer', '先别动测试', 'send']]);
    } finally {
      t.cleanup();
    }
  });

  it('还没送出的可以取消；已经送出的取消不了', () => {
    const t = setup();
    try {
      const waiting = t.put('queue', '等一下', 'q1');
      t.put('queue', '不等了', 'q2');
      const cancelled = t.queue.cancel('t1', 'q2', t.now());
      assert.equal(cancelled?.status, 'cancelled');
      assert.equal(t.queue.byKey('t1', 'q2')?.status, 'cancelled');
      assert.deepEqual(texts(t.queue.pending('t1')), ['等一下']);
      assert.equal(t.queue.byKey('t1', 'q1')?.id, waiting.id);

      t.drain(IDLE);
      assert.equal(t.queue.cancel('t1', 'q1', t.now()), null);
      assert.equal(t.queue.cancel('t1', '没有这个', t.now()), null);
      assert.deepEqual(
        t.queue.list('t1').map((message) => [message.messageKey, message.status]),
        [
          ['q1', 'delivered'],
          ['q2', 'cancelled'],
        ],
      );
    } finally {
      t.cleanup();
    }
  });

  it('不合法的输入被拒绝：空的标识、带 NUL 或超长的文本、空的排队消息、未知的类型', () => {
    const t = setup();
    try {
      const bad = (input: { threadId: string; kind: 'steer' | 'queue'; text: string; messageKey: string }) => {
        const result: EnqueueResult = t.queue.enqueue({ ...input, at: t.now() });
        assert.equal(result.ok, false, JSON.stringify(input));
      };
      bad({ threadId: '', kind: 'queue', text: 'x', messageKey: 'm' });
      bad({ threadId: 't1', kind: 'queue', text: 'x', messageKey: '' });
      bad({ threadId: 't1', kind: 'queue', text: 'x', messageKey: 'a'.repeat(129) });
      bad({ threadId: 't1', kind: 'queue', text: '', messageKey: 'm' });
      bad({ threadId: 't1', kind: 'queue', text: 'a\0b', messageKey: 'm' });
      bad({ threadId: 't1', kind: 'queue', text: 'a'.repeat(64 * 1024 + 1), messageKey: 'm' });
      bad({ threadId: 't1', kind: 'soon' as 'queue', text: 'x', messageKey: 'm' });
      assert.deepEqual(t.queue.list('t1'), []);
      // 引导可以是空的：相当于按一下回车催一催
      assert.equal(t.put('steer', '', 'm').kind, 'steer');
    } finally {
      t.cleanup();
    }
  });

  it('FR-THR-14 消息先落库再送出：服务重启后排队中的消息还在，也不会把送过的再送一遍', () => {
    const t = setup();
    try {
      t.put('queue', '重启前就排上的', 'q1');
      t.drain(IDLE);
      t.put('queue', '还没送出的', 'q2');
      t.db.close();
      t.db = openDb(t.dir);
      const queue = new MessageQueue(t.db);
      assert.deepEqual(texts(queue.pending('t1')), ['还没送出的']);
      assert.deepEqual(
        queue.drain('t1', IDLE, NO_STEER, t.now()).map((item) => item.text),
        ['还没送出的'],
      );
    } finally {
      t.cleanup();
    }
  });
});
