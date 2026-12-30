/**
 * 线程列表打桩与终端打桩的测试：排序、新建校验、新工作树的准备、终端的两个会话。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSeedWorld } from '../../../lib/stub/world.ts';
import { createManualSchedule, createTestContext, immediateSchedule } from '../../../lib/stub/testKit.ts';
import { TransportError, type StubMethods } from '../../../lib/transport.ts';
import { createEngine } from '../shared/engine.ts';
import { createThreadListStub, sortThreads } from './stub.ts';
import { createThreadDetailStub } from '../detail/stub.ts';
import { createTerminalStub } from '../detail/terminalStub.ts';
import { feedShell, createShellState } from '../detail/shell.ts';

type Call = (method: keyof StubMethods, params: unknown) => Promise<unknown>;

function setup(schedule: (fn: () => void, delayMs: number) => unknown = immediateSchedule, setupMs = 1) {
  const world = createSeedWorld();
  const { ctx, events } = createTestContext(world);
  const stubs: Partial<StubMethods> = {
    ...createThreadListStub(world, { schedule, setupMs }),
    ...createThreadDetailStub(world, { schedule }),
    ...createTerminalStub(world),
  };
  const call: Call = async (method, params) => {
    const handler = stubs[method] as ((p: unknown, c: typeof ctx) => unknown) | undefined;
    if (!handler) throw new Error(`打桩缺少方法：${String(method)}`);
    return handler(params, ctx);
  };
  return { world, ctx, events, call };
}

const CREATE = {
  projectRoot: '/Users/dev/code/acme-web',
  driverId: 'claude',
  command: ['claude'],
  mode: 'supervised',
  worktree: 'root',
} as const;

test('列表：默认不含已归档，置顶在前，只列出当前环境', async () => {
  const h = setup();
  const { threads } = (await h.call('thread.list', {})) as { threads: { id: string; isPinned: boolean }[] };
  assert.equal(threads.some((thread) => thread.id === 'thr-docs'), false);
  assert.equal(threads[0]?.id, 'thr-login', '置顶的线程排在最前');
  const withArchived = (await h.call('thread.list', { includeArchived: true })) as { threads: unknown[] };
  assert.equal(withArchived.threads.length, 7);
  assert.ok(h.world.threads.every((thread) => thread.environmentId === h.world.env.environmentId));
});

test('新建：提供方不支持的运行模式、未知的驱动与项目都被拒绝（FR-PRM-01、06）', async () => {
  const h = setup();
  await assert.rejects(
    () => h.call('thread.create', { ...CREATE, driverId: 'acp', mode: 'auto' }),
    (error: unknown) => error instanceof TransportError && error.code === 'invalid_params',
  );
  await assert.rejects(
    () => h.call('thread.create', { ...CREATE, driverId: 'nope' }),
    (error: unknown) => error instanceof TransportError && error.code === 'invalid_params',
  );
  await assert.rejects(
    () => h.call('thread.create', { ...CREATE, projectRoot: '/missing' }),
    (error: unknown) => error instanceof TransportError && error.code === 'invalid_params',
  );
  await assert.rejects(
    () => h.call('thread.create', { ...CREATE, projectRoot: undefined, cwd: '/tmp', worktree: 'new' }),
    (error: unknown) => error instanceof TransportError && error.code === 'invalid_params',
  );
});

test('在工作区根运行的线程与不关联项目的临时线程立刻可用（FR-THR-02）', async () => {
  const h = setup();
  const root = (await h.call('thread.create', CREATE)) as { thread: { status: string; workspace: string; branch: unknown } };
  assert.equal(root.thread.status, 'idle');
  assert.equal(root.thread.workspace, 'root');
  assert.equal(root.thread.branch, null);

  const ephemeral = (await h.call('thread.create', { ...CREATE, projectRoot: undefined, cwd: '/tmp' })) as { thread: { projectId: unknown; projectTitle: string } };
  assert.equal(ephemeral.thread.projectId, null);
  assert.equal(h.events.filter((event) => event.type === 'thread.changed').length, 2);
});

test('开新工作树：先显示正在准备，准备好之后才空闲；准备期间发的消息在之后自动发出（FR-WS-11）', async () => {
  const clock = createManualSchedule();
  const h = setup(clock.schedule, 5000);
  const created = (await h.call('thread.create', { ...CREATE, worktree: 'new' })) as {
    thread: { id: string; status: string; statusReason: string | null };
  };
  const id = created.thread.id;
  assert.equal(created.thread.status, 'waiting');
  assert.equal(created.thread.statusReason, 'working-tree-setup');
  assert.equal(h.world.worktrees.find((tree) => tree.threadId === id)?.diskBytes, 0);

  const early = (await h.call('thread.send', { threadId: id, text: '开始吧', clientMessageId: 'w1' })) as { warning: string | null };
  assert.ok(early.warning);

  assert.equal(h.world.threads.find((t) => t.id === id)?.statusReason, 'working-tree-setup', '准备期间线程还在等');

  // 放行“准备完成”：线程先进入空闲，排队的消息紧接着自动发出，回合开始
  await clock.fireOne();
  const thread = h.world.threads.find((t) => t.id === id);
  assert.equal(thread?.statusReason, 'turn-in-progress', '不再卡在“正在准备”');
  assert.equal(thread?.status, 'running');
  assert.ok((h.world.worktrees.find((tree) => tree.threadId === id)?.diskBytes ?? 0) > 0);
  const started = h.events.filter(
    (event) => event.type === 'thread.event' && event.threadId === id && event.payload.type === 'turn.started',
  );
  assert.equal(started.length, 1);

  // 监督模式下，这个回合会停下来等审批
  await clock.fireAll();
  assert.equal(h.world.threads.find((t) => t.id === id)?.status, 'waiting');
  await createEngine(h.world, { schedule: clock.schedule }).whenIdle();
});

test('env.status 标明当前环境与工作目录', async () => {
  const h = setup();
  const status = (await h.call('env.status', {})) as typeof h.world.env;
  assert.equal(status.environmentId, 'env-local');
  assert.equal(status.workingDirectory, '/Users/dev/code');
});

test('终端：宿主终端与智能体所在的终端分开保存；非伪终端接入的提供方没有原始终端（FR-TRM-02、03）', async () => {
  const h = setup();
  const root = (await h.call('thread.create', { ...CREATE, driverId: 'pty', command: ['/bin/zsh'] })) as { thread: { id: string } };
  const id = root.thread.id;

  await h.call('terminal.open', { threadId: id, session: 'user' });
  const userOpen = h.events.filter((event) => event.type === 'terminal.output' && event.session === 'user');
  assert.equal(userOpen.length, 1);

  await h.call('terminal.input', { threadId: id, session: 'user', data: 'ls\r' });
  const userFrames = h.events.filter((event) => event.type === 'terminal.output' && event.session === 'user');
  assert.equal(userFrames.length, 2);
  assert.equal(
    h.events.filter((event) => event.type === 'terminal.output' && event.session === 'agent').length,
    0,
    '宿主终端的输出不会写进智能体的终端',
  );
  // 终端输出不进事件流（FR-THR-06）
  assert.equal(h.events.filter((event) => event.type === 'thread.event').map((event) => event.type === 'thread.event' && event.payload.type).join(), 'thread.created');

  await assert.rejects(
    () => h.call('terminal.open', { threadId: 'thr-deps', session: 'agent' }),
    (error: unknown) => error instanceof TransportError && error.code === 'unsupported',
  );
  await h.call('terminal.open', { threadId: id, session: 'agent' });
  await h.call('terminal.input', { threadId: id, session: 'agent', data: 'ls\r' });
  assert.equal(h.events.filter((event) => event.type === 'terminal.output' && event.session === 'agent').length, 1);
});

test('极简 shell：回显、退格、未知命令', () => {
  const shell = createShellState();
  assert.equal(feedShell(shell, 'ab', '/repo'), 'ab');
  assert.equal(feedShell(shell, '\u007f', '/repo'), '\b \b');
  assert.equal(shell.line, 'a');
  assert.equal(feedShell(shell, '\r', '/repo'), '\r\nzsh: command not found: a\r\n/repo$ ');
  assert.equal(shell.line, '');
  assert.match(feedShell(shell, 'ls\r', '/repo'), /README\.md/);
});

test('排序函数不改动传入的数组', () => {
  const world = createSeedWorld();
  const before = world.threads.map((thread) => thread.id);
  sortThreads(world.threads);
  assert.deepEqual(
    world.threads.map((thread) => thread.id),
    before,
  );
});
