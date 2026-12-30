import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { providerWait } from '@marina/contracts';
import { ProbeCache } from '../src/providers/probe.ts';
import { providerFixture } from './provider-fixture.ts';
import { waitFor } from './helpers.ts';

function prompts(cwd: string): string[] {
  const log = join(cwd, '.fake-opencode-requests.jsonl');
  return !existsSync(log) ? [] : readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(r => r.path.endsWith('/prompt')).map(r => r.body.text);
}

it('FR-PRV-17 同一实例按顺序等待，另一个实例独立运行。停止和归档撤销排位，不会启动取消的命令', async t => {
  const f = providerFixture(t);
  const a = await f.save('工作');
  const b = await f.save('个人');
  const [first, second, third, fourth, other] = await Promise.all([
    f.thread(a.id, 'one'), f.thread(a.id, 'two'), f.thread(a.id, 'three'), f.thread(a.id, 'four'), f.thread(b.id, 'other'),
  ]);
  const wait = (id: string) => providerWait(f.app.orchestrator.getThread(id)?.statusReason);
  await f.send(first.id, 'ask');
  await f.wait(first.id, 'waiting');
  await f.send(second.id, '撤回');
  await f.send(third.id, '归档');
  await f.send(fourth.id, '排队');
  assert.deepEqual(wait(second.id), { kind: 'capacity', position: 1, limit: 1 });
  assert.equal(wait(third.id)?.position, 2);
  assert.equal(wait(fourth.id)?.position, 3);
  await f.send(other.id, '不受影响');
  await f.completed(other.id);
  assert.deepEqual(prompts(other.cwd), ['不受影响']);
  assert.equal(f.launches().length, 2);
  assert.deepEqual(f.events(second.id).filter(e => e.type === 'turn.started'), []);
  await f.send(second.id, '取消时一并撤回');
  await assert.rejects(f.call('thread.steer', { threadId: second.id, text: '不可提前插话' }), { code: 'conflict' });
  await f.call('thread.stop', { threadId: second.id });
  await f.call('thread.archive', { threadId: third.id });
  assert.deepEqual(wait(fourth.id), { kind: 'capacity', position: 1, limit: 1 });
  assert.equal(f.app.orchestrator.getThread(second.id)?.status, 'idle');
  assert.deepEqual(f.events(second.id).filter(e => e.type === 'message.delivery').map(e => e.state), ['failed', 'failed']);
  assert.deepEqual(f.events(third.id).filter(e => e.type === 'message.delivery').map(e => e.state), ['failed']);
  assert.equal(f.app.orchestrator.getThread(first.id)?.status, 'waiting');
  await f.call('thread.stop', { threadId: first.id });
  await f.completed(fourth.id);
  assert.equal(f.launches().length, 3);
  assert.deepEqual(prompts(second.cwd), []);
  assert.deepEqual(prompts(third.cwd), []);
  assert.deepEqual(prompts(fourth.cwd), ['排队']);
  assert.deepEqual(f.app.orchestrator.store.listPendingEffects(), []);
});

it('FR-PRV-17 已有空闲进程仍要申请名额，改变并发上限立即放行队首，运行中降级不会抢占回合', async t => {
  const f = providerFixture(t);
  let a = await f.save('工作');
  const change = async (limit: number) => {
    a = (await f.call('provider.saveInstance', { id: a.id, expectedUpdatedAt: a.updatedAt,
      config: f.config(a.label, { maxConcurrentTurns: limit }) })).instance;
  };
  const one = await f.thread(a.id, 'one');
  const two = await f.thread(a.id, 'two');
  const three = await f.thread(a.id, 'three');
  await f.send(two.id, '预热');
  await f.completed(two.id);
  await f.send(one.id, 'ask');
  await f.wait(one.id, 'waiting');
  await f.send(two.id, '取消');
  await f.call('thread.stop', { threadId: two.id });
  assert.deepEqual(prompts(two.cwd), ['预热']);
  assert.ok(f.app.runner.has(two.id));
  await f.send(two.id, 'ask');
  await f.send(three.id, '最后');
  await change(2);
  await f.wait(two.id, 'waiting');
  assert.deepEqual(prompts(two.cwd), ['预热', 'ask']);
  assert.deepEqual(prompts(three.cwd), []);
  await change(1);
  await f.call('thread.stop', { threadId: two.id });
  await f.wait(two.id, 'idle');
  assert.deepEqual(prompts(three.cwd), []);
  await f.call('thread.archive', { threadId: one.id });
  await f.completed(three.id);
  assert.deepEqual(prompts(three.cwd), ['最后']);
});

it('FR-PRV-17 等待自检时调高并发上限，保留原有回合并唤醒队首，两次都使用建线程时的配置', async t => {
  const f = providerFixture(t);
  const a = await f.save('原设置');
  const first = await f.thread(a.id, 'one');
  const second = await f.thread(a.id, 'two');
  let unlock!: () => void;
  let started = false;
  const blocked = new Promise<void>(resolve => { unlock = resolve; });
  const original = ProbeCache.prototype.get;
  t.mock.method(ProbeCache.prototype, 'get', async function (this: ProbeCache, ...input: Parameters<typeof original>) {
    if (!started) { started = true; await blocked; }
    return original.apply(this, input);
  });
  await f.send(first.id, '已经取得名额');
  await waitFor(() => started, '等待探测开始');
  await f.send(second.id, '等名额');
  assert.equal(providerWait(f.app.orchestrator.getThread(second.id)?.statusReason)?.kind, 'capacity');
  try {
    await f.call('provider.saveInstance', {
      id: a.id, expectedUpdatedAt: a.updatedAt, config: f.config('新设置', { maxConcurrentTurns: 2 }),
    });
    await f.completed(second.id);
  } finally { unlock(); }
  await f.completed(first.id);
  assert.deepEqual(prompts(first.cwd), ['已经取得名额']);
  assert.deepEqual(prompts(second.cwd), ['等名额']);
  assert.deepEqual(f.launches().map(item => item.group), ['group-原设置', 'group-原设置']);
});

it('FR-PRV-17 收到真实格式的限流事实后更新原因，直到重置时间才重新申请，不换账号', async t => {
  const f = providerFixture(t);
  const a = await f.save('工作');
  const one = await f.thread(a.id, 'one');
  const two = await f.thread(a.id, 'two');
  await f.send(one.id, 'ask');
  await f.wait(one.id, 'waiting');
  await f.send(two.id, '继续');
  const resetAt = Date.now() + 900;
  f.app.orchestrator.recordProviderEvent(one.id, { type: 'rateLimited', resetAt });
  assert.deepEqual(providerWait(f.app.orchestrator.getThread(two.id)?.statusReason), { kind: 'rateLimited', position: 1, resetAt });
  await f.call('thread.stop', { threadId: one.id });
  await f.wait(one.id, 'idle');
  if (Date.now() < resetAt) assert.deepEqual(prompts(two.cwd), []);
  await f.completed(two.id);
  const turn = f.app.orchestrator.readEvents(two.id, 1, 120).find(e => e.payload.type === 'turn.started');
  assert.ok(turn && turn.at >= resetAt);
  assert.deepEqual(prompts(two.cwd), ['继续']);
  assert.ok(f.launches().every(entry => entry.home === a.dataDir));
});

it('FR-PRV-17 排队期间主机重启不会重放消息，清理后手动重发正常', async t => {
  const f = providerFixture(t);
  const a = await f.save('工作');
  const first = await f.thread(a.id, 'one');
  const next = await f.thread(a.id, 'two');
  await f.send(first.id, 'ask');
  await f.wait(first.id, 'waiting');
  await f.send(next.id, '不自动重发');
  await f.restart();
  assert.deepEqual(prompts(next.cwd), []);
  assert.equal(f.app.orchestrator.getThread(next.id)?.status, 'idle');
  assert.deepEqual(f.events(next.id).filter(e => e.type === 'message.delivery').map(e => e.state), ['unconfirmed']);
  await f.send(next.id, '本人重发');
  await f.completed(next.id);
  assert.deepEqual(prompts(next.cwd), ['本人重发']);
});

it('FR-PRV-17 进程启动失败释放名额，目录恢复后新回合不被遗留的计数挡住', async t => {
  const f = providerFixture(t);
  const a = await f.save('工作');
  const first = await f.thread(a.id, 'one');
  const next = await f.thread(a.id, 'two');
  renameSync(a.dataDir, a.dataDir + '-moved');
  await f.send(first.id, '无法启动');
  await f.wait(first.id, 'failed');
  renameSync(a.dataDir + '-moved', a.dataDir);
  await f.send(next.id, '能启动');
  await f.completed(next.id);
  assert.deepEqual(prompts(first.cwd), []);
});

it('FR-PRV-17 首次发送尚未启动或正在复用空闲进程时紧接着提交，回合各自完成，不会合并或提前执行', async t => {
  const f = providerFixture(t);
  const instance = await f.save('工作');
  const x = await f.thread(instance.id, 'x');
  for (let n = 0; n < 2; n++) {
    await Promise.all([f.send(x.id, 'ask'), f.send(x.id, '排队' + n)]);
    await f.wait(x.id, 'waiting');
    assert.equal(prompts(x.cwd).at(-1), 'ask');
    assert.equal(f.app.orchestrator.getThread(x.id)?.pendingFollowUps, 1);
    await f.call('thread.stop', { threadId: x.id });
    await f.completed(x.id, n + 1);
  }
  await waitFor(() => f.app.orchestrator.store.listPendingEffects().length === 0, '发件箱交付完成');
  assert.deepEqual(prompts(x.cwd), ['ask', '排队0', 'ask', '排队1']);
  assert.equal(f.events(x.id).filter(e => e.type === 'turn.started').length, 4);
});
