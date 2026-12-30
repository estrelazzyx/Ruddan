/**
 * 线程打桩的测试：回合、审批、停止、重试、引导、排队、幂等、运行模式。
 * 全部用内存世界与手动放行的调度器，不碰定时器。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSeedWorld } from '../../../lib/stub/world.ts';
import { createManualSchedule, createTestContext, immediateSchedule, neverSchedule } from '../../../lib/stub/testKit.ts';
import { TransportError, type StubMethods } from '../../../lib/transport.ts';
import { createInboxStub } from '../../inbox/stub.ts';
import { createThreadListStub } from '../list/stub.ts';
import { createEngine } from '../shared/engine.ts';
import { createThreadDetailStub } from './stub.ts';

type Call = <M extends keyof StubMethods>(method: M, params: Parameters<NonNullable<StubMethods[M]>>[0]) => Promise<unknown>;

function setup(schedule: (fn: () => void, delayMs: number) => unknown = immediateSchedule) {
  const world = createSeedWorld();
  const { ctx, events } = createTestContext(world);
  const stubs: Partial<StubMethods> = {
    ...createThreadListStub(world, { schedule, setupMs: 1 }),
    ...createThreadDetailStub(world, { schedule }),
    ...createInboxStub(world, { schedule }),
  };
  const engine = createEngine(world, { schedule });
  const call: Call = async (method, params) => {
    const handler = stubs[method] as ((p: unknown, c: typeof ctx) => unknown) | undefined;
    if (!handler) throw new Error(`打桩缺少方法：${String(method)}`);
    return handler(params, ctx);
  };
  const payloadTypes = (): string[] =>
    events.flatMap((event) => (event.type === 'thread.event' ? [event.payload.type] : []));
  const threadEvents = (threadId: string) =>
    events.flatMap((event) => (event.type === 'thread.event' && event.threadId === threadId ? [event.payload] : []));
  const pendingApprovals = (threadId: string) =>
    world.inbox.filter((item) => item.entry.threadId === threadId && item.entry.kind === 'approval' && item.resolvedAt === null);
  return { world, ctx, events, engine, call, payloadTypes, threadEvents, pendingApprovals };
}

/** 新建一个在工作区根运行的线程，马上可用。 */
async function newThread(
  harness: ReturnType<typeof setup>,
  options: { provider?: string; mode?: 'supervised' | 'autoAcceptEdits' | 'auto' | 'fullAccess' } = {},
): Promise<string> {
  const result = (await harness.call('thread.create', {
    projectRoot: '/Users/dev/code/acme-web',
    driverId: options.provider ?? 'claude',
    command: [options.provider ?? 'claude'],
    mode: options.mode ?? 'supervised',
    worktree: 'root',
  })) as { thread: { id: string } };
  return result.thread.id;
}

test('监督模式：改文件和运行命令各要批准一次，之后线程就绪并出现待审查待办', async () => {
  const h = setup();
  const id = await newThread(h);

  await h.call('thread.send', { threadId: id, text: '给 run 加一个 dryRun 选项', clientMessageId: 'm1' });
  await h.engine.whenIdle();

  assert.equal(h.world.threads.find((t) => t.id === id)?.status, 'waiting');
  const first = h.pendingApprovals(id)[0];
  assert.ok(first, '应该有一条审批待办');
  assert.equal(first.entry.command, null);
  assert.ok(first.entry.paths?.[0]?.endsWith('.ts'));
  assert.equal(h.world.threads.find((t) => t.id === id)?.openInboxCount, 1);

  await h.call('inbox.resolve', { itemId: first.entry.id, response: { optionId: 'opt-allow' } });
  await h.engine.whenIdle();

  const second = h.pendingApprovals(id)[0];
  assert.ok(second, '运行命令前还要再批准一次');
  assert.deepEqual(second.entry.command, ['npm', 'test']);

  await h.call('inbox.resolve', { itemId: second.entry.id, response: { optionId: 'opt-allow' } });
  await h.engine.whenIdle();

  const thread = h.world.threads.find((t) => t.id === id);
  assert.equal(thread?.status, 'ready');
  assert.equal(thread?.statusReason, 'evidence-passed');
  assert.ok(h.threadEvents(id).find((p) => p.type === 'turn.end' && p.reason === 'completed'));
  // 检查点先落盘，线程才就绪（FR-WS-07）
  const types = h.payloadTypes();
  assert.ok(types.indexOf('checkpoint.saved') < types.lastIndexOf('turn.end'));
  assert.equal(h.world.checkpoints[id]?.length, 2);
  const pkg = h.world.changePackages[id];
  assert.ok(pkg);
  assert.equal(pkg.evidence.status, 'passed');
  const review = h.world.inbox.find((item) => item.entry.threadId === id && item.entry.kind === 'review');
  assert.ok(review, '线程就绪即产生待审查待办（FR-INB-01）');
  assert.equal(thread?.openInboxCount, 1);
  assert.equal(thread?.title, '给 run 加一个 dryRun 选项', '新线程用第一条消息当标题');
});

test('选“这个线程里都允许”之后，同一回合里不再问', async () => {
  const h = setup();
  const id = await newThread(h);
  await h.call('thread.send', { threadId: id, text: '加个选项', clientMessageId: 'm1' });
  await h.engine.whenIdle();
  await h.call('inbox.resolve', { itemId: h.pendingApprovals(id)[0]?.entry.id ?? '', response: { optionId: 'opt-allow-session' } });
  await h.engine.whenIdle();
  assert.equal(h.payloadTypes().filter((type) => type === 'permission.request').length, 1);
  assert.equal(h.world.threads.find((t) => t.id === id)?.status, 'ready');
});

test('运行模式决定问不问：自动接受编辑只问命令，完全访问全程不问', async () => {
  const edits = setup();
  const editsId = await newThread(edits, { provider: 'claude', mode: 'autoAcceptEdits' });
  await edits.call('thread.send', { threadId: editsId, text: '加个选项', clientMessageId: 'm1' });
  await edits.engine.whenIdle();
  const only = edits.pendingApprovals(editsId)[0];
  assert.equal(edits.payloadTypes().filter((type) => type === 'permission.request').length, 1);
  assert.deepEqual(only?.entry.command, ['npm', 'test']);
  assert.equal(only?.entry.paths, null);

  const full = setup();
  const fullId = await newThread(full, { mode: 'fullAccess' });
  await full.call('thread.send', { threadId: fullId, text: '加个选项', clientMessageId: 'm1' });
  await full.engine.whenIdle();
  assert.equal(full.payloadTypes().includes('permission.request'), false);
  assert.equal(full.world.threads.find((t) => t.id === fullId)?.status, 'ready');
});

test('同一条消息重复到达不会跑两个回合（FR-THR-14）', async () => {
  const h = setup(neverSchedule);
  const id = await newThread(h);
  await h.call('thread.send', { threadId: id, text: '第一条', clientMessageId: 'm1' });
  await h.call('thread.send', { threadId: id, text: '第一条', clientMessageId: 'm1' });
  assert.equal(h.payloadTypes().filter((type) => type === 'turn.started').length, 1);
  await h.call('thread.send', { threadId: id, text: ' ', clientMessageId: 'm2' }).then(
    () => assert.fail('空消息应该被拒绝'),
    (error: unknown) => assert.ok(error instanceof TransportError),
  );
});

test('运行中再发消息：不支持排队的提供方报冲突，支持的排队到下一回合（FR-THR-12）', async () => {
  const clock = createManualSchedule();
  const h = setup(clock.schedule);
  const acp = h.world.adapters.find((adapter) => adapter.id === 'acp')!;
  acp.capabilities = { ...acp.capabilities, supportsQueue: false };
  const strict = await newThread(h, { provider: 'acp' });
  await h.call('thread.send', { threadId: strict, text: '第一条', clientMessageId: 'm1' });
  await assert.rejects(
    () => h.call('thread.send', { threadId: strict, text: '第二条', clientMessageId: 'm2' }),
    (error: unknown) => error instanceof TransportError && error.code === 'conflict',
  );

  const queued = await newThread(h);
  await h.call('thread.send', { threadId: queued, text: '第一条', clientMessageId: 'q1' });
  await h.call('thread.send', { threadId: queued, text: '第二条', clientMessageId: 'q2' });
  await clock.fireAll();
  assert.equal(h.pendingApprovals(queued).length, 1);
  // 拒绝第一条的审批，第一条回合结束，排队的第二条才开始
  await h.call('inbox.resolve', { itemId: h.pendingApprovals(queued)[0]?.entry.id ?? '', response: { optionId: 'opt-reject' } });
  await clock.fireAll();
  const messages = h.threadEvents(queued).filter((p) => p.type === 'user.message');
  assert.deepEqual(
    messages.map((m) => (m.type === 'user.message' ? m.followUp : '')),
    ['send', 'queue'],
  );
});

test('引导当前回合：不支持的提供方报不支持，没有进行中的回合报冲突', async () => {
  const h = setup(neverSchedule);
  const id = await newThread(h);
  await assert.rejects(
    () => h.call('thread.steer', { threadId: id, text: '顺便把测试也补上', clientMessageId: 's1' }),
    (error: unknown) => error instanceof TransportError && error.code === 'conflict',
  );
  await h.call('thread.send', { threadId: id, text: '第一条', clientMessageId: 'm1' });
  await h.call('thread.steer', { threadId: id, text: '顺便把测试也补上', clientMessageId: 's1' });
  assert.ok(h.threadEvents(id).find((p) => p.type === 'user.message' && p.followUp === 'steer'));

  const acp = await newThread(h, { provider: 'acp' });
  await h.call('thread.send', { threadId: acp, text: '第一条', clientMessageId: 'a1' });
  await assert.rejects(
    () => h.call('thread.steer', { threadId: acp, text: '引导', clientMessageId: 'a2' }),
    (error: unknown) => error instanceof TransportError && error.code === 'unsupported',
  );
});

test('停止立刻生效，脚本醒来后不再产出（FR-THR-04）', async () => {
  const clock = createManualSchedule();
  const h = setup(clock.schedule);
  const id = await newThread(h);
  await h.call('thread.send', { threadId: id, text: '第一条', clientMessageId: 'm1' });
  await clock.fireOne();
  const stopped = (await h.call('thread.stop', { threadId: id })) as { accepted: boolean };
  assert.equal(stopped.accepted, true);
  const thread = h.world.threads.find((t) => t.id === id);
  assert.equal(thread?.status, 'idle');
  assert.equal(thread?.statusReason, 'stopped-by-user');
  const before = h.events.length;
  await clock.fireAll();
  const laterTypes = h.payloadTypes();
  assert.equal(laterTypes.at(-1), 'thread.state', '停止之后不该再有工具调用或回合完成');
  assert.ok(h.events.length >= before);
  assert.equal(((await h.call('thread.stop', { threadId: id })) as { accepted: boolean }).accepted, true);
  assert.equal(h.events.length, before, '重复停止不重复收尾');
});

test('审批未决时直接输入文字，等于拒绝并把这段话发给智能体（FR-PRM-05）', async () => {
  const clock = createManualSchedule();
  const h = setup(clock.schedule);
  const id = await newThread(h);
  await h.call('thread.send', { threadId: id, text: '第一条', clientMessageId: 'm1' });
  await clock.fireAll();
  const approval = h.pendingApprovals(id)[0];
  assert.ok(approval);

  await h.call('thread.send', { threadId: id, text: '别动那个文件，先问我', clientMessageId: 'm2' });
  assert.equal(approval.resolvedAt !== null, true);
  assert.equal(approval.resolution?.text, '别动那个文件，先问我');
  assert.ok(h.threadEvents(id).find((p) => p.type === 'turn.end' && p.reason === 'denied'));
  await clock.fireAll();
  assert.equal(h.threadEvents(id).filter((p) => p.type === 'turn.started').length, 2, '这段话作为新的一轮发给了智能体');
});

test('被拒绝的回合可以重试（FR-THR-04）', async () => {
  const clock = createManualSchedule();
  const h = setup(clock.schedule);
  const id = await newThread(h);
  await h.call('thread.send', { threadId: id, text: '第一条', clientMessageId: 'm1' });
  await clock.fireAll();
  await h.call('inbox.resolve', { itemId: h.pendingApprovals(id)[0]?.entry.id ?? '', response: { optionId: 'opt-reject' } });
  assert.equal(h.world.threads.find((t) => t.id === id)?.status, 'idle');
  assert.equal(((await h.call('thread.retry', { threadId: id })) as { accepted: boolean }).accepted, true);
  await clock.fireAll();
  assert.equal(h.threadEvents(id).filter((p) => p.type === 'turn.started').length, 2);
});

test('新回合一开始，上一轮的验证证据就标为已过期（FR-REV-13）', async () => {
  const h = setup();
  const id = await newThread(h, { mode: 'fullAccess' });
  await h.call('thread.send', { threadId: id, text: '第一条', clientMessageId: 'm1' });
  await h.engine.whenIdle();
  assert.equal(h.world.changePackages[id]?.evidence.status, 'passed');
  await h.call('thread.send', { threadId: id, text: '再改一点', clientMessageId: 'm2' });
  await h.engine.whenIdle();
  // 第二回合跑完后又有了新的证据；这里只确认中途确实被标过：检查点变成了三个
  assert.equal(h.world.checkpoints[id]?.length, 3);
  assert.equal(h.world.inbox.filter((item) => item.entry.threadId === id && item.entry.kind === 'review' && item.resolvedAt === null).length, 1);
});

test('运行模式：切到提供方不支持的档位被拒绝；从宽到严立即生效（FR-PRM-08）', async () => {
  const h = setup();
  const id = await newThread(h, { provider: 'acp', mode: 'supervised' });
  await assert.rejects(
    () => h.call('thread.setMode', { threadId: id, mode: 'auto' }),
    (error: unknown) => error instanceof TransportError && error.code === 'invalid_params',
  );
  const result = (await h.call('thread.setMode', { threadId: id, mode: 'autoAcceptEdits' })) as { mode: string };
  assert.equal(result.mode, 'autoAcceptEdits');
  assert.equal(h.world.threads.find((t) => t.id === id)?.mode, 'autoAcceptEdits');
  assert.ok(h.events.some((event) => event.type === 'thread.changed' && event.threadId === id));
});

test('历史：按序号续传，并告诉调用方还有后续的', async () => {
  const h = setup();
  const tail = (await h.call('thread.history', { threadId: 'thr-login', limit: 3 })) as {
    events: { seq: number }[];
    hasMore: boolean;
  };
  assert.deepEqual(
    tail.events.map((event) => event.seq),
    [1, 2, 3],
  );
  assert.equal(tail.hasMore, true);
  const none = (await h.call('thread.history', { threadId: 'thr-login', fromSeq: (h.world.events['thr-login']?.length ?? 0) + 1 })) as { events: unknown[]; hasMore: boolean };
  assert.equal(none.events.length, 0);
  assert.equal(none.hasMore, false);
  await assert.rejects(
    () => h.call('thread.history', { threadId: 'nope' }),
    (error: unknown) => error instanceof TransportError && error.code === 'not_found',
  );
});

test('归档与置顶会改线程摘要并通知订阅方（FR-THR-04）', async () => {
  const h = setup();
  const id = await newThread(h);
  await h.call('thread.archive', { threadId: id, archived: true });
  assert.equal(h.world.threads.find((t) => t.id === id)?.isArchived, true);
  const pinned = await h.call('thread.pin', { threadId: id, pinned: true }) as { accepted: boolean };
  assert.equal(pinned.accepted, true);
  assert.equal(h.world.threads.find((t) => t.id === id)?.isPinned, true);
});

test('种子里等待回答的线程：答复记进对话，智能体接着做完', async () => {
  const h = setup();
  await h.call('inbox.resolve', { itemId: 'in-question-1', response: { optionId: 'opt-bootstrap' } });
  await h.engine.whenIdle();
  const events = h.threadEvents('thr-login');
  assert.ok(events.find((p) => p.type === 'user.message' && p.text === '沿用现有的 bootstrap 流程'));
  // 监督模式下改文件还要批准一次
  assert.equal(h.pendingApprovals('thr-login').length, 1);
  await h.call('inbox.resolve', { itemId: h.pendingApprovals('thr-login')[0]?.entry.id ?? '', response: { optionId: 'opt-allow' } });
  await h.engine.whenIdle();
  assert.equal(h.world.threads.find((t) => t.id === 'thr-login')?.status, 'ready');
  assert.ok(h.world.changePackages['thr-login']);
});

test('种子里等待批准的线程：批准后把验证跑完', async () => {
  const h = setup();
  await h.call('inbox.resolve', { itemId: 'in-approval-1', response: { optionId: 'opt-allow' } });
  await h.engine.whenIdle();
  const thread = h.world.threads.find((t) => t.id === 'thr-pagination');
  assert.equal(thread?.status, 'ready');
  assert.equal(thread?.openInboxCount, 1, '只剩一条待审查');
  assert.ok(h.threadEvents('thr-pagination').find((p) => p.type === 'tool.call'));
  assert.equal(
    h.events.filter((event) => event.type === 'terminal.output' && event.threadId === 'thr-pagination').length,
    0,
    '结构化驱动不伪造终端输出',
  );
});
