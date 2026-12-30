import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdmissionController, describeHolding } from './admission.ts';
import type { Admission, TurnRequest } from './admission.ts';

const turn = (threadId: string, instanceId = 'claude'): TurnRequest => ({ threadId, instanceId });
const started = (requests: TurnRequest[]): string[] => requests.map((request) => `${request.instanceId}:${request.threadId}`);

function outcome(admission: Admission): string {
  return admission.admitted ? 'admitted' : admission.reason;
}

test('FR-PRV-17 G-07 按实例限制并发回合：超出的排队，并说明原因', () => {
  const gates = new AdmissionController({ defaultLimit: 1 });
  gates.setLimit('claude', 2);
  assert.deepEqual(gates.acquire(turn('t1')), { admitted: true, running: 1, limit: 2 });
  assert.deepEqual(gates.acquire(turn('t2')), { admitted: true, running: 2, limit: 2 });
  const held = gates.acquire(turn('t3'));
  assert.deepEqual(held, { admitted: false, reason: 'instance-limit', limit: 2, running: 2, ahead: 0, retryAt: null });
  assert.deepEqual(gates.acquire(turn('t4')), { admitted: false, reason: 'instance-limit', limit: 2, running: 2, ahead: 1, retryAt: null });
  assert.deepEqual(gates.queued('claude'), ['t3', 't4']);
  assert.equal(gates.position(turn('t3')), 'queued');
  assert.equal(gates.position(turn('t1')), 'running');
  assert.equal(gates.position(turn('t9')), 'none');
  // 原因是界面上能直接显示的一句话。
  assert.match(describeHolding(held as Extract<Admission, { admitted: false }>), /最多同时跑 2 个回合/);
  assert.match(describeHolding(held as Extract<Admission, { admitted: false }>, 'en'), /at most 2 turn\(s\) at a time/);

  // 别的实例互不影响，没单独设置过的用默认上限。
  assert.deepEqual(gates.acquire(turn('t1', 'codex')), { admitted: true, running: 1, limit: 1 });
  assert.equal(outcome(gates.acquire(turn('t2', 'codex'))), 'instance-limit');
  assert.equal(gates.limit('claude'), 2);
  assert.equal(gates.limit('codex'), 1);

  // 有回合结束，排队的按先后补上。
  assert.deepEqual(started(gates.release(turn('t1'))), ['claude:t3']);
  assert.deepEqual(gates.running('claude'), ['t2', 't3']);
  assert.deepEqual(started(gates.release(turn('t2'))), ['claude:t4']);
  assert.deepEqual(started(gates.release(turn('t3'))), []);
  assert.deepEqual(gates.queued('claude'), []);
});

test('FR-PRV-17 同一个线程重复申请：在跑的不多占名额，排队的保持原位', () => {
  const gates = new AdmissionController({ defaultLimit: 1 });
  assert.deepEqual(gates.acquire(turn('t1')), { admitted: true, running: 1, limit: 1 });
  assert.deepEqual(gates.acquire(turn('t1')), { admitted: true, running: 1, limit: 1 });
  assert.deepEqual(gates.running('claude'), ['t1']);
  assert.equal((gates.acquire(turn('t2')) as Extract<Admission, { admitted: false }>).ahead, 0);
  assert.equal((gates.acquire(turn('t2')) as Extract<Admission, { admitted: false }>).ahead, 0);
  assert.deepEqual(gates.queued('claude'), ['t2']);
  // 重复的请求在队列里只有一份，所以补上时不会重复启动。
  assert.deepEqual(started(gates.release(turn('t1'))), ['claude:t2']);
  assert.deepEqual(gates.running('claude'), ['t2']);
});

test('FR-PRV-17 额度受限：期间一个都不放行，解除之后按先后补上', () => {
  let clock = 1_000_000;
  const gates = new AdmissionController({ defaultLimit: 2, now: () => clock });
  assert.equal(gates.acquire(turn('t1')).admitted, true);
  // 正在跑的不受影响；新的排进队列，原因写的是额度受限和预计恢复的时刻。
  gates.markRateLimited('claude', clock + 60_000);
  assert.equal(gates.rateLimitedUntil('claude'), clock + 60_000);
  assert.deepEqual(gates.acquire(turn('t2')), { admitted: false, reason: 'rate-limited', limit: 2, running: 1, ahead: 0, retryAt: clock + 60_000 });
  assert.equal((gates.acquire(turn('t3')) as Extract<Admission, { admitted: false }>).reason, 'rate-limited');
  assert.deepEqual(gates.queued('claude'), ['t2', 't3']);
  // 期间即使有名额空出来，也不启动。
  assert.deepEqual(gates.release(turn('t1')), []);
  assert.deepEqual(gates.drain('claude'), []);
  assert.deepEqual(gates.setLimit('claude', 5), []);
  gates.setLimit('claude', 2);

  // 明确解除：排队的按先后补上，能放几个放几个。
  assert.deepEqual(started(gates.markRateLimited('claude', null)), ['claude:t2', 'claude:t3']);
  assert.equal(gates.rateLimitedUntil('claude'), null);

  // 到了时刻自动算解除：下一次补上时就会启动。
  gates.markRateLimited('claude', clock + 30_000);
  assert.deepEqual(gates.acquire(turn('t4')), { admitted: false, reason: 'rate-limited', limit: 2, running: 2, ahead: 0, retryAt: clock + 30_000 });
  assert.deepEqual(started(gates.release(turn('t2'))), []);
  clock += 30_001;
  assert.equal(gates.rateLimitedUntil('claude'), null);
  assert.deepEqual(started(gates.drain('claude')), ['claude:t4']);
  // 传进来的时刻已经过去的，等于没限。
  gates.markRateLimited('claude', clock - 1);
  assert.equal(gates.rateLimitedUntil('claude'), null);
});

test('FR-PRV-17 调低上限不打断在跑的；调高之后排队的补上', () => {
  const gates = new AdmissionController({ defaultLimit: 2 });
  gates.acquire(turn('t1'));
  gates.acquire(turn('t2'));
  assert.equal(outcome(gates.acquire(turn('t3'))), 'instance-limit');
  assert.deepEqual(gates.setLimit('claude', 1), []);
  assert.deepEqual(gates.running('claude'), ['t1', 't2']);
  // 还占着两个，高于上限，结束一个也不放新的。
  assert.deepEqual(gates.release(turn('t1')), []);
  assert.equal(outcome(gates.acquire(turn('t4'))), 'instance-limit');
  assert.deepEqual(started(gates.release(turn('t2'))), ['claude:t3']);
  assert.deepEqual(started(gates.setLimit('claude', 4)), ['claude:t4']);
  assert.deepEqual(gates.running('claude'), ['t3', 't4']);
});

test('FR-PRV-17 撤回排队中的、线程结束：都会让出位置或名额', () => {
  const gates = new AdmissionController({ defaultLimit: 1 });
  gates.acquire(turn('t1'));
  gates.acquire(turn('t2'));
  gates.acquire(turn('t3'));
  // 排在前面的撤回之后，后面的往前挪。
  assert.equal(gates.cancel(turn('t2')), true);
  assert.equal(gates.cancel(turn('t2')), false);
  assert.equal((gates.acquire(turn('t3')) as Extract<Admission, { admitted: false }>).ahead, 0);
  // 在跑的不归 cancel 管。
  assert.equal(gates.cancel(turn('t1')), false);
  assert.deepEqual(gates.running('claude'), ['t1']);

  // 线程结束：在跑的与排队的都从记账里拿掉，空出来的名额给下一个。
  gates.acquire(turn('t4'));
  assert.deepEqual(started(gates.forget('t1')), ['claude:t3']);
  assert.deepEqual(gates.position(turn('t1')), 'none');
  assert.deepEqual(started(gates.forget('t4')), []);
  assert.deepEqual(gates.queued('claude'), []);
  assert.deepEqual(started(gates.release(turn('t3'))), []);
  assert.equal(gates.running('claude').length, 0);
});

test('FR-PRV-17 说明原因的文字与概览', () => {
  const limited = describeHolding({ admitted: false, reason: 'rate-limited', limit: 1, running: 0, ahead: 2, retryAt: new Date(2026, 11, 12, 9, 30).getTime() });
  assert.match(limited, /额度用尽了，预计 .*09:30.* 恢复。恢复后按先后继续，你排在第 3 位。/);
  assert.doesNotMatch(describeHolding({ admitted: false, reason: 'rate-limited', limit: 1, running: 0, ahead: 0, retryAt: null }), /预计/);

  const gates = new AdmissionController({ defaultLimit: 1, now: () => 5_000 });
  gates.acquire(turn('t1'));
  gates.acquire(turn('t2'));
  gates.markRateLimited('claude', 9_000);
  gates.acquire(turn('t9', 'codex'));
  assert.deepEqual(gates.snapshot(), [
    { instanceId: 'claude', limit: 1, running: 1, queued: 1, rateLimitedUntil: 9_000 },
    { instanceId: 'codex', limit: 1, running: 1, queued: 0, rateLimitedUntil: null },
  ]);
});

test('FR-PRV-17 输入不合法直接报错', () => {
  assert.throws(() => new AdmissionController({ defaultLimit: 0 }), TypeError);
  assert.throws(() => new AdmissionController({ defaultLimit: 1.5 }), TypeError);
  assert.throws(() => new AdmissionController().setLimit('claude', 0), TypeError);
  assert.throws(() => new AdmissionController().acquire(turn(' ')), TypeError);
  assert.throws(() => new AdmissionController().acquire(turn('t1', '')), TypeError);
  // 没登记过的实例：什么都没有，不报错。
  const gates = new AdmissionController();
  assert.deepEqual(gates.release(turn('t1')), []);
  assert.equal(gates.cancel(turn('t1')), false);
  assert.deepEqual(gates.running('nope'), []);
});
