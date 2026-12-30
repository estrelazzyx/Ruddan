import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createForegroundProbe, ForegroundSampler } from './foreground.ts';
import { FakeForegroundProbe } from './testing/fakes.ts';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

function setup(minIntervalMs = 100): { probe: FakeForegroundProbe; clock: { now: number }; sampler: ForegroundSampler } {
  const probe = new FakeForegroundProbe();
  const clock = { now: 0 };
  const sampler = new ForegroundSampler({ probe, minIntervalMs, now: () => clock.now });
  return { probe, clock, sampler };
}

describe('前台进程组采样（FR-TRM-06）', () => {
  it('FR-TRM-08 Windows 保留前台进程组未知状态', async () => {
    const probe = createForegroundProbe('win32');
    assert.equal((await probe.readForegroundPgrps([process.pid])).size, 0);
    assert.equal(await probe.readLeaderName(process.pid), null);
  });

  it('登记之后立刻采第一份样本，样本上带着采样时刻', async () => {
    const { probe, sampler } = setup();
    probe.pgrps.set(10, 10);
    probe.names.set(10, 'zsh');
    sampler.watch('a', 10);
    await tick();
    assert.deepEqual(sampler.request('a'), { pgid: 10, name: 'zsh', sampledAt: 0 });
  });

  it('节流窗口之内沿用上一份样本，不去查；过了窗口才查', async () => {
    const { probe, clock, sampler } = setup();
    probe.pgrps.set(10, 10);
    probe.names.set(10, 'zsh');
    sampler.watch('a', 10);
    await tick();
    const first = probe.queries;

    clock.now = 50;
    sampler.request('a');
    sampler.request('a');
    await tick();
    assert.equal(probe.queries, first, '窗口之内来了两帧，一次都没查');

    probe.pgrps.set(10, 99);
    probe.names.set(99, 'node');
    clock.now = 100;
    assert.equal(sampler.request('a')?.pgid, 10, '发这一帧时手头最新的样本还是旧的');
    await tick();
    assert.equal(probe.queries, first + 1);
    assert.deepEqual(sampler.request('a'), { pgid: 99, name: 'node', sampledAt: 100 });
  });

  it('所有该查的会话合并成一次查询', async () => {
    const { probe, clock, sampler } = setup();
    probe.pgrps.set(10, 10);
    probe.pgrps.set(11, 11);
    probe.names.set(10, 'zsh');
    probe.names.set(11, 'bash');
    sampler.watch('a', 10);
    sampler.watch('b', 11);
    await tick();
    const first = probe.queries;

    clock.now = 100;
    sampler.request('a');
    sampler.request('b');
    await tick();
    assert.equal(probe.queries, first + 1, '两个会话只查了一次');
    assert.deepEqual([...probe.lastPids].sort(), [10, 11]);
    assert.equal(sampler.request('a')?.name, 'zsh');
    assert.equal(sampler.request('b')?.name, 'bash');
  });

  it('程序名只在新进程组出现时查一次，之后沿用', async () => {
    const { probe, clock, sampler } = setup();
    probe.pgrps.set(10, 77);
    probe.names.set(77, 'claude');
    sampler.watch('a', 10);
    await tick();
    assert.equal(probe.nameQueries, 1);
    assert.equal(sampler.request('a')?.name, 'claude');

    probe.pgrps.set(10, 88);
    probe.names.set(88, 'codex');
    clock.now = 100;
    sampler.request('a');
    await tick();
    assert.equal(probe.nameQueries, 2);
    assert.equal(sampler.request('a')?.name, 'codex');
  });

  it('领头进程已经退出时程序名记成 ?，不反复去查', async () => {
    const { probe, sampler } = setup();
    probe.pgrps.set(10, 55);
    sampler.watch('a', 10);
    await tick();
    assert.equal(sampler.request('a')?.name, '?');
    const lookups = probe.nameQueries;
    const fresh = await sampler.refresh('a');
    assert.equal(fresh?.name, '?');
    assert.equal(probe.nameQueries, lookups);
  });

  it('进程查不到了就清掉样本，旧样本不冒充现状', async () => {
    const { probe, clock, sampler } = setup();
    probe.pgrps.set(10, 10);
    sampler.watch('a', 10);
    await tick();
    assert.notEqual(sampler.request('a'), null);

    probe.pgrps.delete(10);
    clock.now = 100;
    sampler.request('a');
    await tick();
    assert.equal(sampler.request('a'), null);
  });

  it('按需采样不等节流，立刻查', async () => {
    const { probe, clock, sampler } = setup(60_000);
    probe.pgrps.set(10, 10);
    sampler.watch('a', 10);
    await tick();
    clock.now = 1;
    probe.pgrps.set(10, 42);
    assert.equal(sampler.request('a')?.pgid, 10, '节流窗口很长，随帧的采样不会更新');
    assert.deepEqual(await sampler.refresh('a'), { pgid: 42, name: '?', sampledAt: 1 });
  });

  it('不再跟踪的会话一律返回 null', async () => {
    const { probe, sampler } = setup();
    probe.pgrps.set(10, 10);
    sampler.watch('a', 10);
    await tick();
    sampler.unwatch('a');
    assert.equal(sampler.request('a'), null);
    assert.equal(await sampler.refresh('a'), null);
    assert.equal(sampler.request('never-watched'), null);
  });

  it('探针出错时保留上一份样本：它的采样时刻会说明有多旧', async () => {
    const { probe, clock, sampler } = setup();
    probe.pgrps.set(10, 10);
    sampler.watch('a', 10);
    await tick();
    const before = probe.queries;

    probe.failure = new Error('ps: 命令不可用');
    clock.now = 500;
    sampler.request('a');
    await tick();
    assert.ok(probe.queries > before, '确实去查了');
    assert.deepEqual(sampler.request('a'), { pgid: 10, name: '?', sampledAt: 0 }, '查不到就留着旧的，时刻还是原来的');

    await assert.rejects(sampler.refresh('a'), /ps: 命令不可用/, '按需采样把错误如实抛出来');
    probe.failure = null;
    assert.equal((await sampler.refresh('a'))?.pgid, 10, '探针恢复后又能查到');
  });
});
