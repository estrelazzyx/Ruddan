import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BREAKER_THRESHOLD, CompletionInbox, TaskError, TaskLedger } from './task.ts';
import type { Actor } from './task.ts';

const human: Actor = { kind: 'human', deviceId: 'phone-1' };
const bot: Actor = { kind: 'automation', name: 'scheduler' };

function outcome(fn: () => unknown): string {
  try {
    fn();
    return 'none';
  } catch (error) {
    return error instanceof TaskError ? error.code : `other:${String(error)}`;
  }
}

/** 建一个任务并让它跑起来，返回这次尝试的标识。 */
function running(ledger: TaskLedger, id: string): string {
  ledger.create({ id, title: id });
  const attempt = ledger.requestStart(id);
  ledger.markStarted(id, attempt.id);
  return attempt.id;
}

test('FR-ORG-10 任务与尝试分离：一次任务可以有多次尝试', () => {
  const ledger = new TaskLedger({ now: () => 1 });
  assert.equal(BREAKER_THRESHOLD, 3);
  ledger.create({ id: 't1', title: '修登录' });
  const first = ledger.requestStart('t1');
  assert.equal(first.n, 1);
  assert.equal(first.id, 't1:1');
  assert.equal(ledger.get('t1')?.state, 'starting');
  ledger.markStarted('t1', first.id);
  ledger.markFailed('t1', first.id, '提供方出错');
  assert.equal(ledger.get('t1')?.state, 'failed');

  const second = ledger.requestStart('t1');
  assert.equal(second.n, 2);
  ledger.markStarted('t1', second.id);
  ledger.markWaiting('t1', '等审批');
  assert.equal(ledger.get('t1')?.state, 'waiting');
  assert.equal(ledger.get('t1')?.attempts.at(-1)?.state, 'waiting');
  ledger.markRunning('t1');
  assert.equal(ledger.get('t1')?.attempts.at(-1)?.state, 'running');
  ledger.complete('t1', second.id);

  const task = ledger.get('t1');
  assert.equal(task?.state, 'completed');
  assert.equal(task?.attempts.length, 2);
  assert.equal(task?.attempts[0]?.state, 'failed');
  assert.equal(task?.attempts[1]?.state, 'completed');
  assert.equal(outcome(() => ledger.create({ id: 't1', title: '重复' })), 'duplicate-task');
});

test('FR-ORG-10 完成消息恰好一次：带任务与尝试的标识，重投不重复生效', () => {
  const ledger = new TaskLedger({ now: () => 1 });
  const attemptId = running(ledger, 't1');
  ledger.complete('t1', attemptId);
  const message = ledger.unackedCompletions();
  assert.deepEqual(message, [{ taskId: 't1', attemptId: 't1:1' }]);

  // 下游确认之前，消息一直留着，可以重投。
  assert.deepEqual(ledger.unackedCompletions(), message);
  let effects = 0;
  const inbox = new CompletionInbox();
  const effect = () => {
    effects += 1;
  };
  assert.equal(inbox.apply(message[0] ?? { taskId: '', attemptId: '' }, effect), 'applied');
  assert.equal(inbox.apply(message[0] ?? { taskId: '', attemptId: '' }, effect), 'duplicate');
  assert.equal(effects, 1);
  assert.equal(ledger.ackCompletion('t1'), true);
  assert.equal(ledger.ackCompletion('t1'), false);
  assert.deepEqual(ledger.unackedCompletions(), []);

  // 消费方重启之后仍然记得已经生效过。
  const restarted = new CompletionInbox();
  restarted.restoreApplied(inbox.appliedKeys());
  assert.equal(restarted.apply(message[0] ?? { taskId: '', attemptId: '' }, effect), 'duplicate');
  assert.equal(effects, 1);
});

test('FR-ORG-10 连续 3 次启动失败即熔断，只有人能复位', () => {
  const ledger = new TaskLedger({ now: () => 1 });
  ledger.create({ id: 't1', title: '起不来' });
  const fail = (): string => {
    const attempt = ledger.requestStart('t1');
    return ledger.markStartFailed('t1', attempt.id, '启动失败').state;
  };
  assert.equal(fail(), 'failed');
  assert.equal(fail(), 'failed');
  assert.equal(fail(), 'circuitOpen');
  assert.equal(ledger.get('t1')?.consecutiveStartFailures, 3);
  assert.equal(outcome(() => ledger.requestStart('t1')), 'circuit-open');
  assert.equal(outcome(() => ledger.resetBreaker('t1', bot)), 'needs-human');
  assert.equal(outcome(() => ledger.resetBreaker('t1', undefined)), 'needs-human');
  assert.equal(ledger.resetBreaker('t1', human).state, 'pending');
  assert.equal(ledger.get('t1')?.consecutiveStartFailures, 0);

  // 中间成功启动过一次，计数从头再来，不会误熔断。
  const attempt = ledger.requestStart('t1');
  ledger.markStarted('t1', attempt.id);
  ledger.markFailed('t1', attempt.id, '运行中出错');
  assert.equal(fail(), 'failed');
  assert.equal(fail(), 'failed');
  assert.equal(ledger.get('t1')?.state, 'failed');
});

test('FR-ORG-10 DP-10 拿不到退出证据时标「状态未知」，不自动回收，只有人能了结', () => {
  const ledger = new TaskLedger({ now: () => 1 });
  const attemptId = running(ledger, 't1');
  assert.equal(ledger.reclaimable('t1'), false);
  ledger.requestStop('t1');
  assert.equal(ledger.get('t1')?.state, 'stopping');
  // 没有退出证据不能确认停止：沉默、超时都不算。
  assert.equal(outcome(() => ledger.confirmStopped('t1', attemptId, undefined)), 'proof-required');
  assert.equal(outcome(() => ledger.confirmStopped('t1', attemptId, null as never)), 'proof-required');
  assert.equal(ledger.get('t1')?.state, 'stopping');

  const unknown = ledger.markUnknown('t1', attemptId, '服务重启后找不到进程句柄，也没有收到退出信号');
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.reason?.includes('退出信号'), true);
  assert.equal(ledger.reclaimable('t1'), false);
  // 状态未知之后，任何自动流程都动不了它。
  assert.equal(outcome(() => ledger.requestStart('t1')), 'invalid-transition');
  assert.equal(outcome(() => ledger.requestStop('t1')), 'invalid-transition');
  assert.equal(outcome(() => ledger.markFailed('t1', attemptId, '算了')), 'invalid-transition');
  assert.equal(outcome(() => ledger.complete('t1', attemptId)), 'invalid-transition');
  assert.equal(outcome(() => ledger.resetBreaker('t1', human)), 'invalid-transition');
  assert.equal(outcome(() => ledger.resolveUnknown('t1', bot, { kind: 'running', attemptId })), 'needs-human');
  assert.equal(
    outcome(() => ledger.resolveUnknown('t1', human, { kind: 'stopped', attemptId, exit: undefined as never })),
    'proof-required',
  );

  // 人确认它还在跑：回到运行中，证据标记清掉。
  const alive = ledger.resolveUnknown('t1', human, { kind: 'running', attemptId });
  assert.equal(alive.state, 'running');
  assert.equal(ledger.get('t1')?.attempts[0]?.unproven, false);
  // 再一次拿不到证据，人拿着证据确认已停。
  ledger.requestStop('t1');
  ledger.markUnknown('t1', attemptId, '还是没有退出信号');
  const stopped = ledger.resolveUnknown('t1', human, { kind: 'stopped', attemptId, exit: { kind: 'exited', code: 137 } });
  assert.equal(stopped.state, 'stopped');
  assert.deepEqual(ledger.get('t1')?.attempts[0]?.exit, { kind: 'exited', code: 137 });
  assert.equal(ledger.reclaimable('t1'), true);
});

test('FR-ORG-10 非法迁移与不存在的标识都被拒', () => {
  const ledger = new TaskLedger({ now: () => 1 });
  ledger.create({ id: 't1', title: 't' });
  // 还没启动，什么都不能做。
  assert.equal(outcome(() => ledger.complete('t1', 't1:1')), 'invalid-transition');
  assert.equal(outcome(() => ledger.markRunning('t1')), 'invalid-transition');
  assert.equal(outcome(() => ledger.markWaiting('t1', 'x')), 'invalid-transition');
  assert.equal(outcome(() => ledger.requestStop('t1')), 'invalid-transition');
  assert.equal(outcome(() => ledger.requestStart('nope')), 'unknown-task');
  assert.equal(ledger.get('nope'), undefined);
  assert.equal(ledger.reclaimable('nope'), false);
  // 任务对、尝试不对。
  const attempt = ledger.requestStart('t1');
  assert.equal(outcome(() => ledger.markStarted('t1', 't1:9')), 'unknown-attempt');
  // 拿到了退出证据、状态也对了，才确认停止。
  ledger.markStarted('t1', attempt.id);
  ledger.requestStop('t1');
  assert.equal(ledger.confirmStopped('t1', attempt.id, { kind: 'signaled', signal: 'SIGTERM' }).state, 'stopped');
});

test('FR-ORG-10 快照与恢复：重启后状态一致，待确认的完成消息不丢', () => {
  const ledger = new TaskLedger({ now: () => 1 });
  const done = running(ledger, 'done');
  ledger.complete('done', done);
  const waiting = running(ledger, 'waiting');
  ledger.markUnknown('waiting', waiting, '拿不到退出证据');

  const restarted = new TaskLedger({ now: () => 999 });
  restarted.restore(JSON.parse(JSON.stringify(ledger.snapshot())) as ReturnType<typeof ledger.snapshot>);
  assert.deepEqual(restarted.get('waiting'), ledger.get('waiting'));
  assert.equal(restarted.get('waiting')?.state, 'unknown');
  assert.equal(restarted.reclaimable('waiting'), false);
  assert.deepEqual(restarted.unackedCompletions(), [{ taskId: 'done', attemptId: done }]);
  // 恢复出来的是副本，两边的改动互不影响。
  assert.equal(restarted.ackCompletion('done'), true);
  assert.deepEqual(restarted.unackedCompletions(), []);
  assert.deepEqual(ledger.unackedCompletions(), [{ taskId: 'done', attemptId: done }]);
  assert.equal(ledger.get('done')?.state, 'completed');
});
