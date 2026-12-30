import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffSnapshots, PrWatchError, PrWatcher } from './pr-watch.ts';
import type { CheckStatus, PrSnapshot } from './pr-watch.ts';

function snapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    repo: 'acme/shop',
    number: 7,
    headSha: 'abc',
    checks: [],
    reviews: [],
    mergeable: true,
    inMergeQueue: false,
    commentIds: [],
    ...overrides,
  };
}

const check = (name: string, status: CheckStatus, required = false) => ({ name, status, required });
const kindsOf = (wakes: ReturnType<PrWatcher['poll']>): string[][] => wakes.map((wake) => wake.events.map((event) => event.kind));

test('FR-GIT-05 比较前后两次快照得出事件；第一次只建立基线', () => {
  assert.deepEqual(diffSnapshots(null, snapshot({ checks: [check('ci', 'failure')] }), 1), []);

  const base = snapshot({
    checks: [check('lint', 'success', true), check('ci', 'running', true)],
    reviews: [{ id: 'r1', state: 'commented', submittedAt: 1 }],
    commentIds: ['c1'],
  });
  const next = snapshot({
    checks: [check('lint', 'success', true), check('ci', 'failure', true), check('e2e', 'failure')],
    reviews: [
      { id: 'r1', state: 'commented', submittedAt: 1 },
      { id: 'r2', state: 'changesRequested', submittedAt: 2 },
    ],
    mergeable: false,
    inMergeQueue: true,
    commentIds: ['c1', 'c2'],
  });
  const events = diffSnapshots(base, next, 2);
  assert.deepEqual(
    events.map((event) => event.kind),
    ['checks.failed', 'review.new', 'conflict', 'mergeQueue.entered', 'comment.new'],
  );
  assert.deepEqual(events[0]?.details, ['ci', 'e2e']);
  assert.deepEqual(events[1]?.details, ['r2:changesRequested']);
  assert.equal(events[0]?.at, 2);
  // 一直在失败的检查不会每次都报。
  assert.deepEqual(diffSnapshots(next, next, 3), []);

  // 必需检查全部通过才算；没有标记为必需的检查时，不存在这件事。
  const passed = snapshot({ checks: [check('lint', 'success', true), check('ci', 'success', true)] });
  assert.deepEqual(
    diffSnapshots(base, passed, 4).map((event) => event.kind),
    ['checks.requiredPassed'],
  );
  assert.deepEqual(
    diffSnapshots(
      snapshot({ checks: [check('ci', 'running')] }),
      snapshot({ checks: [check('ci', 'success')] }),
      5,
    ),
    [],
  );
});

test('FR-GIT-05 仅评论类事件默认不唤醒；止损之后只发一条摘要，然后停止唤醒直到有人复位', () => {
  let now = 0;
  const watcher = new PrWatcher({ now: () => now, policy: { aggregateMs: 0, maxWakesPerWindow: 3, windowMs: 1000 } });
  watcher.watch({ threadId: 'th-parent', isSubagent: false, snapshot: snapshot() });

  assert.deepEqual(watcher.poll('th-parent', snapshot({ commentIds: ['c1'] })), []);

  now = 0;
  const first = watcher.poll('th-parent', snapshot({ checks: [check('ci', 'failure')] }));
  assert.deepEqual(kindsOf(first), [['checks.failed']]);
  assert.equal(first[0]?.summary, false);

  // 同一次轮询里，检查失败与冲突是两类事件，各唤醒一次。
  now = 100;
  const second = watcher.poll('th-parent', snapshot({ checks: [check('ci', 'failure'), check('e2e', 'failure')], mergeable: false }));
  assert.deepEqual(kindsOf(second), [['checks.failed'], ['conflict']]);

  // 窗口内已经唤醒了 3 次：再来的事件聚合成一条摘要，并从此不再唤醒。
  now = 200;
  const summary = watcher.poll('th-parent', snapshot({ checks: [check('ci', 'failure'), check('e2e', 'failure'), check('a11y', 'failure')] }));
  assert.equal(summary.length, 1);
  assert.equal(summary[0]?.summary, true);
  assert.deepEqual(kindsOf(summary), [['checks.failed']]);
  assert.equal(watcher.state('th-parent')?.tripped, true);

  now = 300;
  assert.deepEqual(watcher.poll('th-parent', snapshot({ inMergeQueue: true })), []);
  assert.ok((watcher.state('th-parent')?.suppressed ?? 0) >= 1);

  // 自动流程不能复位；人可以，复位之后恢复唤醒。
  assert.throws(
    () => watcher.reset('th-parent', { kind: 'automation', name: 'bot' }),
    (error: unknown) => error instanceof PrWatchError && error.code === 'needs-human',
  );
  watcher.reset('th-parent', { kind: 'human', deviceId: 'phone-1' });
  now = 400;
  const resumed = watcher.poll('th-parent', snapshot({ reviews: [{ id: 'r9', state: 'approved', submittedAt: 1 }] }));
  assert.deepEqual(kindsOf(resumed), [['review.new']]);
});

test('FR-GIT-05 同类事件在聚合窗口内合成一次唤醒', () => {
  let now = 0;
  const watcher = new PrWatcher({ now: () => now, policy: { aggregateMs: 60_000 } });
  watcher.watch({ threadId: 't', isSubagent: false, snapshot: snapshot() });
  assert.deepEqual(watcher.poll('t', snapshot({ checks: [check('ci', 'failure')] })), []);
  now = 30_000;
  assert.deepEqual(watcher.poll('t', snapshot({ checks: [check('ci', 'failure'), check('e2e', 'failure')] })), []);
  now = 60_000;
  const wakes = watcher.poll('t', snapshot({ checks: [check('ci', 'failure'), check('e2e', 'failure')] }));
  assert.equal(wakes.length, 1);
  assert.deepEqual(
    wakes[0]?.events.map((event) => event.details),
    [['ci'], ['e2e']],
  );
  // 已经发出去了，不会重复。
  now = 90_000;
  assert.deepEqual(watcher.poll('t', snapshot({ checks: [check('ci', 'failure'), check('e2e', 'failure')] })), []);
});

test('FR-GIT-05 子智能体不监视 PR，由父线程监视', () => {
  const watcher = new PrWatcher({ now: () => 0, policy: { aggregateMs: 0, wakeOnComments: true } });
  assert.throws(
    () => watcher.watch({ threadId: 'child', isSubagent: true, snapshot: snapshot() }),
    (error: unknown) => error instanceof PrWatchError && error.code === 'subagent',
  );
  assert.equal(watcher.isWatched('child'), false);

  watcher.watch({ threadId: 'p', isSubagent: false, snapshot: snapshot() });
  assert.throws(
    () => watcher.watch({ threadId: 'p', isSubagent: false, snapshot: snapshot() }),
    (error: unknown) => error instanceof PrWatchError && error.code === 'already-watched',
  );
  assert.throws(() => watcher.poll('ghost', snapshot()), /没有在监视/);
  assert.throws(() => watcher.reset('ghost', undefined), /没有在监视/);

  // 明确打开之后，评论类事件才唤醒。
  assert.deepEqual(kindsOf(watcher.poll('p', snapshot({ commentIds: ['c1'] }))), [['comment.new']]);
  assert.equal(watcher.unwatch('p'), true);
  assert.equal(watcher.unwatch('p'), false);
  assert.throws(() => watcher.watch({ threadId: ' ', isSubagent: false, snapshot: snapshot() }), TypeError);
});

test('FR-GIT-05 G-14 快照不完整时不出误报：同一个分支头上同一项检查只报一次失败', () => {
  const watcher = new PrWatcher({ now: () => 0, policy: { aggregateMs: 0 } });
  watcher.watch({ threadId: 't', isSubagent: false, snapshot: snapshot({ checks: [check('ci', 'running')] }) });
  assert.deepEqual(kindsOf(watcher.poll('t', snapshot({ checks: [check('ci', 'failure')] }))), [['checks.failed']]);
  // 检查这一份没读全，「原来失败的检查不见了」只是没读到，不该有别的事件。
  assert.deepEqual(watcher.poll('t', snapshot({ checks: [], incomplete: ['checks'] })), []);
  // 下一份读全了，那项检查还在失败：这个分支头上已经报过，不再报。
  assert.deepEqual(watcher.poll('t', snapshot({ checks: [check('ci', 'failure')] })), []);
  // 推了新的提交，检查重新跑：新的失败要重新报。
  assert.deepEqual(
    kindsOf(watcher.poll('t', snapshot({ headSha: 'def', checks: [check('ci', 'failure')] }))),
    [['checks.failed']],
  );
});

test('FR-GIT-05 冲突状态未知时不下结论', () => {
  const watcher = new PrWatcher({ now: () => 0, policy: { aggregateMs: 0 } });
  watcher.watch({ threadId: 't', isSubagent: false, snapshot: snapshot({ mergeable: true }) });
  // 平台还在算。
  assert.deepEqual(watcher.poll('t', snapshot({ mergeable: null })), []);
  // 从未知变成有冲突：说不清是什么时候开始的，不当作新发生。
  assert.deepEqual(watcher.poll('t', snapshot({ mergeable: false })), []);
  assert.deepEqual(watcher.poll('t', snapshot({ mergeable: true })), []);
  // 从「没冲突」变成「有冲突」才算新发生。
  assert.deepEqual(kindsOf(watcher.poll('t', snapshot({ mergeable: false }))), [['conflict']]);

  const unknownStart = new PrWatcher({ now: () => 0, policy: { aggregateMs: 0 } });
  unknownStart.watch({ threadId: 'u', isSubagent: false, snapshot: snapshot({ mergeable: null }) });
  assert.deepEqual(unknownStart.poll('u', snapshot({ mergeable: false })), []);
});

test('FR-GIT-05 G-14 评论没读全时，不把当时没读到的旧评论当成新评论', () => {
  const watcher = new PrWatcher({ now: () => 0, policy: { aggregateMs: 0, wakeOnComments: true } });
  // 登记的时候评论就没读全（分页被截断或读取失败）。
  watcher.watch({ threadId: 't', isSubagent: false, snapshot: snapshot({ commentIds: ['c5'], incomplete: ['comments'] }) });
  // 读全了：排在见过的评论（c5）之前的才算新来的，再往后的 c4 是当时没读到的旧评论。
  let wake = watcher.poll('t', snapshot({ commentIds: ['c7', 'c6', 'c5', 'c4'] }));
  assert.deepEqual(wake[0]?.events.map((event) => event.details), [['c7', 'c6']]);
  // 全是当时没读到的旧评论：一条也不报。
  const quiet = new PrWatcher({ now: () => 0, policy: { aggregateMs: 0, wakeOnComments: true } });
  quiet.watch({ threadId: 'q', isSubagent: false, snapshot: snapshot({ commentIds: ['c3'], incomplete: ['comments'] }) });
  assert.deepEqual(quiet.poll('q', snapshot({ commentIds: ['c3', 'c2', 'c1'] })), []);

  // 上一份整段没读到（一条评论都没有）：之后读到的旧评论都见过，只有真正新来的才报。
  const failedRead = new PrWatcher({ now: () => 0, policy: { aggregateMs: 0, wakeOnComments: true } });
  failedRead.watch({ threadId: 'f', isSubagent: false, snapshot: snapshot({ commentIds: ['c3'] }) });
  assert.deepEqual(failedRead.poll('f', snapshot({ commentIds: [], incomplete: ['comments'] })), []);
  wake = failedRead.poll('f', snapshot({ commentIds: ['c4', 'c3'] }));
  assert.deepEqual(wake[0]?.events.map((event) => event.details), [['c4']]);
  // 上一份是读全的：它里面没有的，就是新来的。
  const complete = new PrWatcher({ now: () => 0, policy: { aggregateMs: 0, wakeOnComments: true } });
  complete.watch({ threadId: 'c', isSubagent: false, snapshot: snapshot({ commentIds: ['c3'] }) });
  wake = complete.poll('c', snapshot({ commentIds: ['c4', 'c3', 'c2'] }));
  assert.deepEqual(wake[0]?.events.map((event) => event.details), [['c4', 'c2']]);
});
