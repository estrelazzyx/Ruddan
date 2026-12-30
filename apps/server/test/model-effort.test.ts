import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { ProviderAdapter } from '@marina/provider-core';
import { bootKernel, waitFor } from './helpers.ts';
import { scratch } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';

it('FR-PRV-08 模型与推理强度一起选择、重启沿用、切换模型不继承另一模型的强度', async t => {
  const folder = scratch('turn-effort');
  const fake = new FakeAdapter();
  const packets: unknown[] = [];
  const driver: ProviderAdapter = {
    id: 'with-effort',
    capabilities: { ...fake.capabilities, supportsModelSelection: true, supportsTurnModel: true, supportsTurnEffort: true },
    startSession(input, emit) {
      const session = fake.startSession(input, emit);
      const write = session.write.bind(session);
      session.write = (text, images, model, effort) => {
        packets.push([model ?? input.model, effort]);
        write(text, images, model);
      };
      return session;
    },
  };
  const boot = () => bootKernel(folder.dir, new Map([[driver.id, driver]]));
  let k = boot();
  t.after(() => { k.close(); folder.cleanup(); });
  let sequence = 0;
  const run = (data: object) => k.orchestrator.execute({ commandId: 'effort-' + ++sequence, ...data });
  const created = await run({ type: 'thread.create', driverId: driver.id, cwd: folder.dir,
    command: ['/agent'], model: 'demo-A', effort: 'low' });
  assert.ok(created.ok && created.threadId);
  const threadId = created.threadId;
  const summary = () => k.orchestrator.getThread(threadId)!;
  const send = (extra: object) => run({ type: 'thread.send', threadId, text: 'continue', ...extra });
  assert.equal(summary().effort, 'low');
  assert.equal((await send({ effort: 'execute' })).ok, false);
  assert.equal((await send({ effort: 'high', followUp: 'queue' })).ok, false);
  assert.ok((await send({})).ok);
  await waitFor(() => packets.length === 1, '首条消息');
  assert.ok((await send({ model: 'demo-B', effort: 'high' })).ok);
  await waitFor(() => packets.length === 2, '更换模型');
  assert.ok((await send({})).ok);
  await waitFor(() => packets.length === 3, '同一会话继续');
  assert.deepEqual(packets[2], ['demo-B', 'high']);
  k.abandon();
  k = boot();
  assert.equal(summary().model, 'demo-B');
  assert.equal(summary().effort, 'high');
  assert.ok((await send({})).ok);
  await waitFor(() => packets.length === 4, '重启后重开');
  assert.ok((await send({ model: 'demo-C' })).ok);
  await waitFor(() => packets.length === 5, '仅更换模型');
  assert.equal(summary().effort, undefined);
  assert.deepEqual(packets, [['demo-A', 'low'], ['demo-B', 'high'], ['demo-B', 'high'], ['demo-B', 'high'], ['demo-C', undefined]]);
});

it('FR-PRV-08 未声明支持推理强度的驱动拒绝创建和单消息设置', async t => {
  const root = scratch('unsupported-effort');
  const k = bootKernel(root.dir);
  t.after(() => { k.close(); root.cleanup(); });
  const base = { type: 'thread.create', driverId: 'fake', cwd: root.dir, command: ['/agent'] };
  assert.equal((await k.orchestrator.execute({ ...base, commandId: '1', effort: 'high' })).ok, false);
  const r = await k.orchestrator.execute({ ...base, commandId: '2' });
  assert.ok(r.ok);
  const reply = await k.orchestrator.execute({ type: 'thread.send', commandId: '3', threadId: r.threadId, text: 'hello', effort: 'high' });
  assert.equal(reply.ok, false);
  assert.equal(k.adapter!.sessions.length, 0);
});
