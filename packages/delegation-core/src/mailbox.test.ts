import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Mailboxes } from './mailbox.ts';

test('FR-ORG-11 邮箱加唤醒：同一收件人积压多条只唤醒一次，取信有序，取走即确认', () => {
  const woken: string[] = [];
  const boxes = new Mailboxes({ wake: (to) => woken.push(to), now: () => 7 });
  boxes.send('worker', { from: 'coordinator', body: '一' });
  boxes.send('worker', { from: 'coordinator', body: '二' });
  boxes.send('worker', { from: 'reviewer', body: '三' });
  assert.deepEqual(woken, ['worker']);
  assert.equal(boxes.totalWakeCalls(), 1);
  assert.equal(boxes.pending('worker'), 3);

  const taken = boxes.drain('worker');
  assert.deepEqual(
    taken.map((message) => [message.from, message.body, message.at]),
    [
      ['coordinator', '一', 7],
      ['coordinator', '二', 7],
      ['reviewer', '三', 7],
    ],
  );
  assert.equal(boxes.pending('worker'), 0);
  assert.deepEqual(boxes.drain('worker'), []);

  // 取走之后再来的信，会重新唤醒一次。
  boxes.send('worker', { from: 'coordinator', body: '四' });
  assert.deepEqual(woken, ['worker', 'worker']);
  // 只看不取。
  assert.equal(boxes.peek('worker').length, 1);
  assert.equal(boxes.pending('worker'), 1);
  // 不同收件人互不影响。
  boxes.send('other', { from: 'coordinator', body: 'x' });
  assert.deepEqual(woken, ['worker', 'worker', 'other']);
});

test('FR-ORG-11 不向终端型智能体的输入框注入文字：信留在邮箱里，不唤醒它', () => {
  const woken: string[] = [];
  const boxes = new Mailboxes({ wake: (to) => woken.push(to), isTerminalAgent: (to) => to === 'terminal' });
  const result = boxes.send('terminal', { from: 'coordinator', body: '继续' });
  assert.equal(result.accepted, false);
  if (!result.accepted) assert.equal(result.reason, 'terminal-agent');
  assert.deepEqual(woken, []);
  assert.equal(boxes.pending('terminal'), 1);
  // 它自己通过结构化通道来取，取的时候同样不需要谁去唤醒它。
  assert.deepEqual(
    boxes.drain('terminal').map((message) => message.body),
    ['继续'],
  );
  assert.deepEqual(woken, []);
});

test('FR-ORG-11 没有轮询：模块里没有任何定时器', () => {
  const source = readFileSync(new URL('./mailbox.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /setInterval|setTimeout|node:timers/);
});
