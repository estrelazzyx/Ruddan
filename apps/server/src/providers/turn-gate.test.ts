import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ProviderInstance } from './types.ts';
import { TurnGate, type TurnGrant, type TurnWait } from './turn-gate.ts';

// 每个提供方实例自己的回合闸门：同时进行的回合有上限，超出的排队并说明原因；实例额度受限时不再启动新回合。

const clock = { now: 1_700_000_000_000 };

const instance = (id: string, maxConcurrentTurns: number): ProviderInstance => ({
  id,
  driverId: 'driver-a',
  label: id,
  program: null,
  dataDir: null,
  env: {},
  args: [],
  secretNames: [],
  maxConcurrentTurns,
  createdAt: 0,
  updatedAt: 0,
});

const granted = (result: TurnGrant): boolean => result.granted;
const waiting = (result: TurnGrant): TurnWait => {
  assert.equal(result.granted, false, '应当没拿到');
  return result.granted === false ? result.wait : (undefined as never);
};

describe('回合闸门：按实例限并发（FR-PRV-17）', () => {
  it('上限之内直接拿到；到了上限就排队，原因里写明上限、进行中几个、排第几', () => {
    const gate = new TurnGate({ now: () => clock.now });
    const work = instance('work', 2);
    assert.deepEqual(gate.acquire(work, 't1'), { granted: true });
    assert.deepEqual(gate.acquire(work, 't2'), { granted: true });
    assert.deepEqual(waiting(gate.acquire(work, 't3')), { kind: 'capacity', limit: 2, active: 2, position: 1, resetAt: null });
    assert.deepEqual(waiting(gate.acquire(work, 't4')), { kind: 'capacity', limit: 2, active: 2, position: 2, resetAt: null });
    assert.deepEqual(gate.status('work'), { active: 2, waiting: 2, rateLimited: false, resetAt: null });
  });

  it('上限是 1 的实例：第二个回合一定排队', () => {
    const gate = new TurnGate({ now: () => clock.now });
    const solo = instance('solo', 1);
    assert.equal(granted(gate.acquire(solo, 'a')), true);
    assert.equal(waiting(gate.acquire(solo, 'b')).kind, 'capacity');
  });

  it('先来先启动：有回合结束，排队里的按先后补位，一次补到上限为止', () => {
    const gate = new TurnGate({ now: () => clock.now });
    const work = instance('work', 2);
    gate.acquire(work, 't1');
    gate.acquire(work, 't2');
    gate.acquire(work, 't3');
    gate.acquire(work, 't4');
    gate.acquire(work, 't5');

    gate.release('work');
    assert.deepEqual(gate.settle(work), ['t3'], '只让出一个名额，就只放行一个');
    assert.deepEqual(gate.status('work'), { active: 2, waiting: 2, rateLimited: false, resetAt: null });

    gate.release('work');
    gate.release('work');
    assert.deepEqual(gate.settle(work), ['t4', 't5'], '让出两个名额，按先后放行两个');
    assert.deepEqual(gate.settle(work), [], '没有人排队了');
    assert.deepEqual(gate.status('work'), { active: 2, waiting: 0, rateLimited: false, resetAt: null });
  });

  it('同一个线程重复请求不重复排队，位次也不变', () => {
    const gate = new TurnGate({ now: () => clock.now });
    const work = instance('work', 1);
    gate.acquire(work, 't1');
    gate.acquire(work, 't2');
    assert.equal(waiting(gate.acquire(work, 't2')).position, 1);
    gate.acquire(work, 't3');
    assert.equal(waiting(gate.acquire(work, 't2')).position, 1);
    assert.deepEqual(gate.status('work'), { active: 1, waiting: 2, rateLimited: false, resetAt: null });
    gate.release('work');
    assert.deepEqual(gate.settle(work), ['t2']);
  });

  it('排队中的线程不等了：从队列里拿掉，不占名额，后面的人往前挪', () => {
    const gate = new TurnGate({ now: () => clock.now });
    const work = instance('work', 1);
    gate.acquire(work, 't1');
    gate.acquire(work, 't2');
    gate.acquire(work, 't3');
    assert.equal(gate.cancel('work', 't2'), true);
    assert.equal(gate.cancel('work', 't2'), false, '已经不在队列里了');
    assert.equal(gate.cancel('nope', 't2'), false);
    assert.deepEqual(waiting(gate.acquire(work, 't3')), { kind: 'capacity', limit: 1, active: 1, position: 1, resetAt: null });
    gate.release('work');
    assert.deepEqual(gate.settle(work), ['t3']);
  });

  it('放行之后启动不了回合：要替它让出名额，否则会被一直占着', () => {
    const gate = new TurnGate({ now: () => clock.now });
    const work = instance('work', 1);
    gate.acquire(work, 't1');
    gate.acquire(work, 't2');
    gate.release('work');
    assert.deepEqual(gate.settle(work), ['t2']);
    // 调用方发现 t2 已经归档，起不了回合
    gate.release('work');
    assert.deepEqual(gate.settle(work), []);
    assert.equal(granted(gate.acquire(work, 't9')), true);
  });

  it('实例之间互不影响：各自的上限、各自的队列（FR-PRV-03）', () => {
    const gate = new TurnGate({ now: () => clock.now });
    const personal = instance('personal', 1);
    const team = instance('team', 1);
    gate.acquire(personal, 'p1');
    assert.equal(granted(gate.acquire(team, 'w1')), true, '另一个实例不受影响');
    assert.equal(waiting(gate.acquire(personal, 'p2')).kind, 'capacity');
    gate.release('team');
    assert.deepEqual(gate.settle(personal), [], '别的实例让出名额，不会放行这个实例的队列');
    assert.deepEqual(gate.settle(team), []);
  });

  it('上限调小之后不再多放行；已经在跑的回合不打扰', () => {
    const gate = new TurnGate({ now: () => clock.now });
    gate.acquire(instance('work', 3), 't1');
    gate.acquire(instance('work', 3), 't2');
    gate.acquire(instance('work', 3), 't3');
    const smaller = instance('work', 1);
    assert.deepEqual(waiting(gate.acquire(smaller, 't4')), { kind: 'capacity', limit: 1, active: 3, position: 1, resetAt: null });
    gate.release('work');
    gate.release('work');
    assert.deepEqual(gate.settle(smaller), [], '还在跑的那一个已经占满了新的上限');
    gate.release('work');
    assert.deepEqual(gate.settle(smaller), ['t4']);
  });

  it('多余的释放不会把计数减成负数，也不会凭空多出名额', () => {
    const gate = new TurnGate({ now: () => clock.now });
    gate.release('never-seen');
    gate.release('work');
    assert.equal(gate.status('work').active, 0);
    gate.acquire(instance('work', 1), 't1');
    gate.release('work');
    gate.release('work');
    gate.release('work');
    gate.acquire(instance('work', 1), 't2');
    assert.equal(waiting(gate.acquire(instance('work', 1), 't3')).kind, 'capacity');
  });
});

describe('回合闸门：与“额度受限”联动（FR-PRV-17、FR-PRV-07）', () => {
  it('实例额度受限时，哪怕有空位也不启动新回合；原因变成额度受限，并带提供方给的恢复时间', () => {
    const gate = new TurnGate({ now: () => clock.now });
    const work = instance('work', 2);
    gate.acquire(work, 't1');
    clock.now += 1000;
    gate.noteRateLimited('work', clock.now + 5 * 60_000);

    assert.deepEqual(waiting(gate.acquire(work, 't2')), {
      kind: 'rateLimited',
      limit: 2,
      active: 1,
      position: 1,
      resetAt: clock.now + 5 * 60_000,
    });
    assert.deepEqual(gate.settle(work), [], '有空位也不放行');
    assert.deepEqual(gate.status('work'), { active: 1, waiting: 1, rateLimited: true, resetAt: clock.now + 5 * 60_000 });
  });

  it('已经因为并发满在排队的线程，原因跟着变成额度受限；到点之后又变回并发满或被放行', () => {
    const gate = new TurnGate({ now: () => clock.now });
    const work = instance('work', 1);
    gate.acquire(work, 't1');
    gate.acquire(work, 't2');
    assert.equal(waiting(gate.acquire(work, 't2')).kind, 'capacity');
    assert.deepEqual(gate.waitReason(work, 't2'), { kind: 'capacity', limit: 1, active: 1, position: 1, resetAt: null });

    const resetAt = clock.now + 30_000;
    gate.noteRateLimited('work', resetAt);
    assert.deepEqual(gate.waitReason(work, 't2'), { kind: 'rateLimited', limit: 1, active: 1, position: 1, resetAt });

    // 还没到点：让出名额也不放行
    gate.release('work');
    assert.deepEqual(gate.settle(work), []);
    assert.equal(gate.waitReason(work, 't2')?.kind, 'rateLimited');

    // 到点了：不用谁来说一声，下一次问的时候自己解除
    clock.now = resetAt + 1;
    assert.deepEqual(gate.waitReason(work, 't2'), { kind: 'capacity', limit: 1, active: 0, position: 1, resetAt: null });
    assert.deepEqual(gate.settle(work), ['t2']);
    assert.deepEqual(gate.status('work'), { active: 1, waiting: 0, rateLimited: false, resetAt: null });
  });

  it('提供方没给恢复时间：先按住一阵子（默认 60 秒）；其间有回合正常结束就提前解除', () => {
    const gate = new TurnGate({ now: () => clock.now });
    const work = instance('work', 1);
    gate.noteRateLimited('work', null);
    assert.deepEqual(gate.status('work'), { active: 0, waiting: 0, rateLimited: true, resetAt: clock.now + 60_000 });
    assert.equal(waiting(gate.acquire(work, 't1')).kind, 'rateLimited');

    clock.now += 60_000;
    assert.equal(gate.status('work').rateLimited, false, '按住的时间过了');
    assert.deepEqual(gate.settle(work), ['t1']);
  });

  it('没给恢复时间时的默认时长可以配；再报一次就重新计', () => {
    const gate = new TurnGate({ now: () => clock.now, defaultHoldMs: 5_000 });
    gate.noteRateLimited('work', null);
    clock.now += 4_000;
    gate.noteRateLimited('work', null);
    clock.now += 4_000;
    assert.equal(gate.status('work').rateLimited, true, '第二次报的时候重新计了 5 秒');
    clock.now += 2_000;
    assert.equal(gate.status('work').rateLimited, false);
  });

  it('有回合正常结束：提供方又能服务了，不再按住', () => {
    const gate = new TurnGate({ now: () => clock.now });
    const work = instance('work', 2);
    gate.acquire(work, 't1');
    gate.acquire(work, 't2');
    gate.acquire(work, 't3');
    gate.noteRateLimited('work', clock.now + 3_600_000);
    gate.release('work');
    assert.deepEqual(gate.settle(work), []);

    gate.clearRateLimited('work');
    assert.deepEqual(gate.settle(work), ['t3'], '一个回合正常结束了：队列接着走');
  });

  it('恢复时间已经过去，或者恢复时间比现在还早：不按住', () => {
    const gate = new TurnGate({ now: () => clock.now });
    gate.noteRateLimited('work', clock.now - 1);
    assert.equal(gate.status('work').rateLimited, false);
    gate.noteRateLimited('work', clock.now);
    assert.equal(gate.status('work').rateLimited, false);
    assert.equal(granted(gate.acquire(instance('work', 1), 't1')), true);
  });

  it('额度受限只影响那一个实例', () => {
    const gate = new TurnGate({ now: () => clock.now });
    gate.noteRateLimited('a', clock.now + 60_000);
    assert.equal(granted(gate.acquire(instance('b', 1), 't1')), true);
    assert.deepEqual(gate.status('b'), { active: 1, waiting: 0, rateLimited: false, resetAt: null });
  });

  it('不在排队中的线程没有原因；从没听说过的实例是空的', () => {
    const gate = new TurnGate({ now: () => clock.now });
    assert.equal(gate.waitReason(instance('work', 1), 't1'), null);
    assert.deepEqual(gate.status('fresh'), { active: 0, waiting: 0, rateLimited: false, resetAt: null });
    assert.deepEqual(gate.settle(instance('fresh', 2)), []);
  });
});
