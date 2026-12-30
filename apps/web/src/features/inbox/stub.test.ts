/**
 * 收件箱打桩的测试：排序、答复校验、去重、稍后处理。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSeedWorld } from '../../lib/stub/world.ts';
import { createTestContext } from '../../lib/stub/testKit.ts';
import { TransportError, type StubMethods } from '../../lib/transport.ts';
import { createThreadDetailStub } from '../threads/detail/stub.ts';
import { createInboxStub, sortInbox } from './stub.ts';

function setup(schedule: (fn: () => void, delayMs: number) => unknown = () => undefined) {
  const world = createSeedWorld(1_700_000_000_000);
  const { ctx, events, setNow } = createTestContext(world);
  const stubs: Partial<StubMethods> = { ...createInboxStub(world, { schedule }), ...createThreadDetailStub(world, { schedule }) };
  const call = async <M extends keyof StubMethods>(method: M, params: unknown) => {
    const handler = stubs[method] as ((p: unknown, c: typeof ctx) => unknown) | undefined;
    if (!handler) throw new Error(`打桩缺少方法：${String(method)}`);
    return handler(params, ctx);
  };
  return { world, ctx, events, setNow, call };
}

const MINUTE = 60_000;

test('默认排序：风险高的在前，同等风险下等得久的在前（FR-INB-07）', async () => {
  const h = setup();
  const { items } = (await h.call('inbox.list', {})) as { items: { id: string }[] };
  assert.deepEqual(
    items.map((item) => item.id),
    ['in-approval-1', 'in-failure-1', 'in-question-1', 'in-waiting-1', 'in-review-1', 'in-review-2'],
  );
});

test('每条待办都带齐类型、线程标题、项目、环境、时间与一句话摘要（FR-INB-02）', async () => {
  const h = setup();
  const { items } = (await h.call('inbox.list', {})) as { items: Record<string, unknown>[] };
  for (const item of items) {
    assert.ok('projectRoot' in item && (item.projectRoot === null || typeof item.projectRoot === 'string'));
    for (const key of ['kind', 'threadTitle', 'environmentId', 'createdAt', 'summary', 'id', 'threadId']) {
      assert.ok(item[key] !== undefined && item[key] !== null && item[key] !== '', `${item.id} 缺少 ${key}`);
    }
  }
});

test('审批必须能拒绝，选项 ID 必须是给过的，重复处理被拒（FR-PRM-03、FR-INB-05）', async () => {
  const h = setup();
  const approval = (await h.call('inbox.list', {})) as { items: { options: { id: string }[] }[] };
  assert.ok(approval.items.flatMap((item) => item.options ?? []).some((option) => option.id === 'opt-reject'));

  await assert.rejects(
    () => h.call('inbox.resolve', { itemId: 'in-approval-1', response: { optionId: 'opt-made-up' } }),
    (error: unknown) => error instanceof TransportError && error.code === 'invalid_params',
  );
  await assert.rejects(
    () => h.call('inbox.resolve', { itemId: 'in-approval-1' }),
    (error: unknown) => error instanceof TransportError && error.code === 'invalid_params',
  );
  await assert.rejects(
    () => h.call('inbox.resolve', { itemId: 'in-approval-1', response: { text: '   ' } }),
    (error: unknown) => error instanceof TransportError && error.code === 'invalid_params',
  );
  await h.call('inbox.resolve', { itemId: 'in-approval-1', response: { optionId: 'opt-reject' } });
  await assert.rejects(
    () => h.call('inbox.resolve', { itemId: 'in-approval-1', response: { optionId: 'opt-allow' } }),
    (error: unknown) => error instanceof TransportError && error.code === 'conflict',
  );
});

test('处理后立即消失，留痕完整，线程的待办计数减一', async () => {
  const h = setup();
  await h.call('inbox.resolve', { itemId: 'in-question-1', response: { optionId: 'opt-new' } });
  const { items } = (await h.call('inbox.list', {})) as { items: { id: string }[] };
  assert.equal(items.some((item) => item.id === 'in-question-1'), false);

  const resolved = h.world.inbox.find((item) => item.entry.id === 'in-question-1');
  assert.equal(resolved?.resolution?.optionId, 'opt-new');
  assert.equal(resolved?.resolution?.by !== undefined, true);
  assert.equal(resolved?.resolution?.at, resolved?.resolvedAt);
  assert.equal(h.world.threads.find((t) => t.id === 'thr-login')?.openInboxCount, 0);
  assert.ok(h.events.some((event) => event.type === 'inbox.changed' && event.removed.includes('in-question-1')));
  assert.ok(h.events.some((event) => event.type === 'thread.changed' && event.threadId === 'thr-login'));
});

test('待审查与失败类待办不需要答复就能标记已处理（FR-INB-04）', async () => {
  const h = setup();
  await h.call('inbox.dismiss', { itemId: 'in-review-1' });
  await h.call('inbox.dismiss', { itemId: 'in-failure-1' });
  const { items } = (await h.call('inbox.list', {})) as { items: unknown[] };
  assert.equal(items.length, 4);
});

test('稍后处理：到期之前不出现，到期后重新出现并通知（FR-INB-08）', async () => {
  const fired: Array<() => void> = [];
  const h = setup((fn) => {
    fired.push(fn);
    return undefined;
  });
  const until = h.ctx.now() + 15 * MINUTE;
  await h.call('inbox.snooze', { itemId: 'in-failure-1', until });

  const hidden = (await h.call('inbox.list', {})) as { items: { id: string }[] };
  assert.equal(hidden.items.some((item) => item.id === 'in-failure-1'), false);
  const withSnoozed = (await h.call('inbox.list', { includeSnoozed: true })) as { items: unknown[] };
  assert.equal(withSnoozed.items.length, 6);

  assert.equal(fired.length, 1);
  fired[0]?.();
  const back = (await h.call('inbox.list', {})) as { items: { id: string }[] };
  assert.equal(back.items.some((item) => item.id === 'in-failure-1'), true);
  assert.ok(h.events.some((event) => event.type === 'inbox.changed' && event.changed.includes('in-failure-1')));

  await assert.rejects(
    () => h.call('inbox.snooze', { itemId: 'in-failure-1', until: h.ctx.now() - 1 }),
    (error: unknown) => error instanceof TransportError && error.code === 'invalid_params',
  );
});

test('排序函数不改动传入的数组', () => {
  const world = createSeedWorld(1_700_000_000_000);
  const original = world.inbox.map((item) => item.entry.id);
  sortInbox(world.inbox.map((item) => item.entry));
  assert.deepEqual(
    world.inbox.map((item) => item.entry.id),
    original,
  );
});
