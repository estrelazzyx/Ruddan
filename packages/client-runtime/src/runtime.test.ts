import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createBackoff } from './backoff.ts';
import { createConnection, type RpcConnection } from './connection.ts';
import { createFakeClock, type FakeClock } from './fake-clock.ts';
import { createMemoryLink, createMemoryRpcServer } from './memory-transport.ts';
import { OFTEN_OFFLINE_THRESHOLD_SECONDS, createRuntime, mapHealthState } from './runtime.ts';
import { asConnection, createScriptedPort, settle } from './testing.ts';
import { PortError } from './types.ts';

type Respond = (method: string, params: unknown) => unknown;

const lists: Respond = (method) =>
  method === 'thread.list' ? { threads: [{ id: 'A', updatedAt: 1, lastSeq: 0 }] } : method === 'inbox.list' ? { items: [] } : {};

function makeConnection(
  clock: FakeClock,
  respond: Respond = lists,
  options: { unreachable?: boolean } = {},
): RpcConnection {
  return createConnection({
    dial: async () => {
      if (options.unreachable) throw new Error('主机休眠');
      const link = createMemoryLink();
      const server = createMemoryRpcServer(link.server);
      server.onRequest(respond);
      await link.client.open();
      return link.client;
    },
    // 退避可精确断言：500、1000、2000、2000……
    backoff: createBackoff({ baseMs: 1000, capMs: 4000, random: () => 0.5 }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    rpc: { timeoutMs: 0 },
  });
}

const timers = (clock: FakeClock) => ({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });

describe('多环境：一个离线不阻塞其他，也不报为连接失败（FR-ENV-07、12；FR-RMT-17）', () => {
  it('环境 A 连不上：A 显示离线，B 照常加载，B 的加载不等 A', async () => {
    const clock = createFakeClock();
    const runtime = createRuntime();
    const a = runtime.add({ id: 'A', name: '家里的电脑', connection: makeConnection(clock, lists, { unreachable: true }), ...timers(clock) });
    const b = runtime.add({ id: 'B', name: '公司电脑', connection: makeConnection(clock), ...timers(clock) });
    await clock.flush();
    assert.equal(a.state(), 'offline');
    assert.equal(b.state(), 'online');
    await assert.rejects(a.domain.load(), (error: unknown) => error instanceof PortError && error.code === 'offline');
    await b.domain.load();
    assert.equal(b.domain.threads().length, 1);
    // A 的离线原因在健康信号里；状态本身不叫「失败」。
    assert.equal(a.state(), 'offline');
    assert.equal(a.health().lastError, '主机休眠');
    assert.equal(a.domain.threads().length, 0);
    assert.equal(a.name, '家里的电脑');
  });

  it('切换当前环境；移除当前环境后顺延到剩下的第一个', () => {
    const clock = createFakeClock();
    const runtime = createRuntime();
    const a = runtime.add({ id: 'A', connection: makeConnection(clock, lists, { unreachable: true }), ...timers(clock) });
    runtime.add({ id: 'B', connection: makeConnection(clock), ...timers(clock) });
    assert.equal(runtime.activeId(), 'A');
    runtime.setActive('B');
    assert.equal(runtime.activeId(), 'B');
    runtime.remove('B');
    assert.equal(runtime.activeId(), 'A');
    assert.deepEqual(runtime.list().map((environment) => environment.id), ['A']);
    assert.throws(() => runtime.add({ id: 'A', connection: a.connection }), /已经登记/);
    assert.throws(() => runtime.setActive('B'), /没有登记/);
    assert.equal(runtime.get('B'), null);
  });

  it('状态里没有「失败」：没开始是 never，正在连是 connecting，主动关闭是 closed', async () => {
    const clock = createFakeClock();
    const runtime = createRuntime();
    const idle = runtime.add({
      id: 'idle',
      connection: createConnection({ dial: async () => {
        throw new Error('用不到');
      }, autoConnect: false, ...timers(clock) }),
      ...timers(clock),
    });
    assert.equal(idle.state(), 'never');
    const connecting = runtime.add({ id: 'connecting', connection: createConnection({ dial: () => new Promise(() => {}), ...timers(clock) }), ...timers(clock) });
    await clock.flush();
    assert.equal(connecting.state(), 'connecting');
    const online = runtime.add({ id: 'online', connection: makeConnection(clock), ...timers(clock) });
    await clock.flush();
    online.connection.close();
    assert.equal(online.state(), 'closed');
    assert.deepEqual(mapHealthState('reconnecting'), 'offline');
  });

  it('常离线：一天在线不足 22 小时被标记；在线时长由外部注入', () => {
    const clock = createFakeClock();
    const runtime = createRuntime();
    const often = runtime.add({ id: 'A', connection: makeConnection(clock, lists, { unreachable: true }), presence: { onlineSecondsLastDay: 3600 }, ...timers(clock) });
    const normal = runtime.add({ id: 'B', connection: makeConnection(clock), presence: { onlineSecondsLastDay: OFTEN_OFFLINE_THRESHOLD_SECONDS }, ...timers(clock) });
    assert.equal(often.oftenOffline(), true);
    assert.equal(normal.oftenOffline(), false);
    often.setPresence(OFTEN_OFFLINE_THRESHOLD_SECONDS + 1);
    assert.equal(often.oftenOffline(), false);
  });

  it('传输健康与数据新鲜度是两个信号：连着但有订阅追不上时，健康是已连接、数据是落后', async () => {
    const clock = createFakeClock();
    const runtime = createRuntime();
    const p = createScriptedPort((method) => {
      if (method === 'thread.subscribe') throw Object.assign(new Error('线程不存在'), { code: 'not_found' });
      return lists(method, {});
    });
    const environment = runtime.add({ id: 'A', connection: asConnection(p.port), ...timers(clock) });
    p.setStatus('connected');
    await settle();
    assert.equal(environment.freshness().connected, true);
    assert.equal(environment.freshness().behind, false);
    assert.ok(environment.freshness().lastDataAt !== null);
    environment.domain.subscribe('A', () => {});
    await settle();
    assert.equal(environment.health().state, 'connected');
    assert.equal(environment.freshness().behind, true);
    assert.deepEqual([environment.freshness().subscribed, environment.freshness().live], [1, 0]);
  });
});
