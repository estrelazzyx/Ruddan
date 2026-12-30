import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFakeClock } from '@marina/client-runtime';
import { createRoutePlanner } from './planner.ts';
import type { Route } from './types.ts';

function route(id: string, kind: Route['kind'], url: string | null = null, priority?: number): Route {
  return {
    id,
    environmentId: 'env-1',
    kind,
    url: kind === 'ssh' ? null : (url ?? (kind === 'public' ? `wss://${id}.example.com/rpc` : `ws://10.0.0.${id.charCodeAt(0) % 250}:47101/rpc`)),
    ...(kind === 'ssh' ? { ssh: { host: 'home.example.com', user: 'me' } } : {}),
    ...(priority === undefined ? {} : { priority }),
    label: null,
  };
}

const ids = (plan: { preferred: { route: Route }[]; fallback: { route: Route }[] }): string[] => [
  ...plan.preferred.map((item) => item.route.id),
  ...plan.fallback.map((item) => item.route.id),
];

describe('路由规划：先试哪条（FR-RMT-08）', () => {
  it('按优先级排；没写优先级的按类型：局域网、组网、SSH、公网', () => {
    const planner = createRoutePlanner();
    const plan = planner.plan([route('d', 'public'), route('c', 'ssh'), route('b', 'tailnet'), route('a', 'lan')]);
    assert.deepEqual(ids(plan), ['a', 'b', 'c', 'd']);
    assert.deepEqual(
      plan.preferred.map((item) => item.priority),
      [0, 10, 20, 30],
    );
    assert.deepEqual(plan.skipped, []);
  });

  it('写了优先级的以它为准；同一优先级里实测延迟小的在前，没测过的排在后面', () => {
    const planner = createRoutePlanner();
    planner.recordSuccess('slow', 80);
    planner.recordSuccess('fast', 12);
    const plan = planner.plan([
      route('fast', 'tailnet', undefined, 1),
      route('untested', 'tailnet', undefined, 1),
      route('slow', 'tailnet', undefined, 1),
      route('lan-but-late', 'lan', undefined, 5),
    ]);
    assert.deepEqual(ids(plan), ['fast', 'slow', 'untested', 'lan-but-late']);
  });

  it('刚失败过的路由先歇一会儿，让位给别的；歇够了回到前排', () => {
    const clock = createFakeClock(1_000_000);
    const planner = createRoutePlanner({ now: clock.now, quarantineBaseMs: 2_000, quarantineMaxMs: 60_000 });
    planner.recordFailure('a');
    let plan = planner.plan([route('a', 'lan'), route('b', 'tailnet')]);
    assert.deepEqual(ids(plan), ['b', 'a'], 'b 先试，a 垫底');
    assert.deepEqual(plan.preferred.map((item) => item.route.id), ['b']);
    assert.deepEqual(plan.fallback.map((item) => item.route.id), ['a']);
    assert.equal(plan.fallback[0]?.consecutiveFailures, 1);
    assert.equal(plan.fallback[0]?.quarantineUntil, 1_002_000);
    // 还没歇够：仍然让位。
    clock.advance(1_999);
    assert.deepEqual(ids(planner.plan([route('a', 'lan'), route('b', 'tailnet')])), ['b', 'a']);
    // 歇够了：局域网优先级高，回到第一。
    clock.advance(1);
    assert.deepEqual(ids(planner.plan([route('a', 'lan'), route('b', 'tailnet')])), ['a', 'b']);
  });

  it('连续失败歇得越久，有上限；连上一次就清零并记下延迟', () => {
    const clock = createFakeClock(0);
    const planner = createRoutePlanner({ now: clock.now, quarantineBaseMs: 1_000, quarantineMaxMs: 5_000 });
    const holdAfter = (): number => {
      planner.recordFailure('a');
      return planner.note('a')?.quarantineUntil ?? -1;
    };
    assert.equal(holdAfter(), 1_000);
    clock.advance(1_000);
    assert.equal(holdAfter(), 3_000, '第二次：2 秒');
    clock.advance(2_000);
    assert.equal(holdAfter(), 7_000, '第三次：4 秒');
    clock.advance(4_000);
    assert.equal(holdAfter(), 12_000, '封顶 5 秒')
    assert.equal(planner.note('a')?.consecutiveFailures, 4);
    planner.recordSuccess('a', 35);
    assert.deepEqual(planner.note('a'), { latencyMs: 35, quarantineUntil: null, consecutiveFailures: 0, lastFailureAt: null });
    assert.deepEqual(ids(planner.plan([route('a', 'lan')])), ['a']);
  });

  it('歇着的不扔掉：只剩它时照样拿来兜底，歇得最早结束的在前', () => {
    const clock = createFakeClock(0);
    const planner = createRoutePlanner({ now: clock.now, quarantineBaseMs: 1_000 });
    planner.recordFailure('a');
    clock.advance(500);
    planner.recordFailure('b');
    const plan = planner.plan([route('a', 'lan'), route('b', 'lan')]);
    assert.deepEqual(plan.preferred, []);
    assert.deepEqual(plan.fallback.map((item) => item.route.id), ['a', 'b']);
  });

  it('用不了的单列出来并写明原因：不合法的、会降级的（只对经 HTTPS 配对的设备）', () => {
    const planner = createRoutePlanner();
    const routes = [
      route('lan', 'lan'),
      route('bad', 'public', 'ws://203.0.113.5:47101/rpc'),
      { ...route('secret', 'lan'), url: 'wss://user:pw@10.0.0.1/rpc' },
    ];
    const plan = planner.plan(routes);
    assert.deepEqual(ids(plan), ['lan']);
    assert.deepEqual(
      plan.skipped.map((item) => [item.route.id, item.reason]),
      [
        ['bad', 'invalid'],
        ['secret', 'invalid'],
      ],
    );
    assert.match(plan.skipped[0]?.message ?? '', /公网上的明文/);
    assert.match(plan.skipped[1]?.message ?? '', /用户名或密码/);

    const tls = planner.plan([route('lan', 'lan'), route('tls', 'public', 'wss://marina.example.com/rpc')], { minTransport: 'tls' });
    assert.deepEqual(ids(tls), ['tls']);
    assert.equal(tls.skipped[0]?.reason, 'downgrade');
    assert.match(tls.skipped[0]?.message ?? '', /HTTPS 配对/);
    // 明文配对的设备不受这条限制。
    assert.deepEqual(ids(planner.plan([route('lan', 'lan')], { minTransport: 'loopback' })), ['lan']);
  });

  it('reset：只清一条，或全清', () => {
    const planner = createRoutePlanner();
    planner.recordFailure('a');
    planner.recordFailure('b');
    planner.reset('a');
    assert.equal(planner.note('a'), null);
    assert.notEqual(planner.note('b'), null);
    planner.reset();
    assert.equal(planner.note('b'), null);
  });
});
