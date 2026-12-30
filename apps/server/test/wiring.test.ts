/**
 * 内核把领域模块接进来之后的行为（A4、A5 的接线）。每条都经过真实的编排器、状态库与模块。
 */
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { PermissionMode, ProviderCapabilities } from '@marina/contracts';
import type { ProviderAdapter, ProviderEvent, ProviderSession, StartSessionInput } from '@marina/provider-core';
import { PTY_CAPABILITIES } from '@marina/provider-pty';
import { FAKE_CAPABILITIES, FakeAdapter, FakeSession } from './fake-adapter.ts';
import { bootKernel, createThread, tempDir, waitFor, type Kernel } from './helpers.ts';
import { git, makeRepo, write } from '../src/workspace/test-helpers.ts';

type Receipt = Awaited<ReturnType<Kernel['orchestrator']['execute']>>;
type PermissionRequest = Extract<ProviderEvent, { type: 'permission.request' }>;

const create = (kernel: Kernel, patch: Record<string, unknown> = {}): Promise<Receipt> =>
  kernel.orchestrator.execute({ commandId: 'create', type: 'thread.create', driverId: 'fake', command: ['/fake/agent'], cwd: kernel.dataDir, ...patch });
const send = (kernel: Kernel, threadId: string, commandId: string, text: string, patch: Record<string, unknown> = {}): Promise<Receipt> =>
  kernel.orchestrator.execute({ commandId, type: 'thread.send', threadId, text, ...patch });
const threadOf = (kernel: Kernel, threadId: string) => kernel.orchestrator.getThread(threadId);
const eventsOf = (kernel: Kernel, threadId: string) => kernel.orchestrator.readEvents(threadId, 1, 1000);
const session = (kernel: Kernel, index = 0): FakeSession | undefined => kernel.adapter?.sessions[index];
const codeOf = (receipt: Receipt): string | undefined => (receipt.ok ? undefined : receipt.error.code);

/** 建一个线程；建不出来时把回执原样抛出来。 */
async function newThread(kernel: Kernel, patch: Record<string, unknown> = {}): Promise<string> {
  const receipt = await create(kernel, patch);
  if (!receipt.ok || receipt.threadId === undefined) throw new Error(`建线程失败：${JSON.stringify(receipt)}`);
  return receipt.threadId;
}

/** 装一个内核，“fake”驱动换成给定的能力声明：会话的行为不变，只改对外声明的能力。 */
function bootAs(prefix: string, capabilities: ProviderCapabilities): { kernel: Kernel; backing: FakeAdapter } {
  const backing = new FakeAdapter();
  const driver: ProviderAdapter = { id: 'fake', capabilities, startSession: (input, emit) => backing.startSession(input, emit) };
  return { kernel: bootKernel(tempDir(prefix), new Map<string, ProviderAdapter>([['fake', driver]])), backing };
}

/** 能在运行中即时切换模式的假会话：记下交给它的每一档模式。 */
class SwitchableSession extends FakeSession {
  readonly modes: string[] = [];

  setMode(mode: PermissionMode): void {
    this.modes.push(mode);
  }
}

class SwitchableAdapter extends FakeAdapter {
  override startSession(input: StartSessionInput, emit: (event: ProviderEvent) => void): ProviderSession {
    const session = new SwitchableSession(input, emit, this.sessions.length + 1);
    this.sessions.push(session);
    emit({ type: 'started', pid: 1000 + this.sessions.length });
    return session;
  }
}

/** 一条文件修改类的审批请求，提供方说明了哪个选项是放行。 */
const editRequest = (requestId: string, patch: Partial<PermissionRequest> = {}): ProviderEvent => ({
  type: 'permission.request',
  requestId,
  summary: '修改 src/a.js',
  options: [
    { id: 'yes', label: '允许' },
    { id: 'no', label: '拒绝' },
  ],
  kind: 'fileEdit',
  detail: { command: null, paths: ['src/a.js'] },
  optionOutcomes: { yes: 'allow', no: 'deny' },
  ...patch,
});

describe('建线程：运行模式（FR-PRM-01、02、06）', () => {
  it('FR-PRM-01 提供方不支持的档不顶替：明确选了就拒绝，也不建线程；支持的跟着线程落库', async () => {
    const { kernel } = bootAs('mode', { ...FAKE_CAPABILITIES, permissionModes: ['supervised', 'autoAcceptEdits'] });
    try {
      const refused = await create(kernel, { commandId: 'c1', mode: 'fullAccess' });
      assert.equal(codeOf(refused), 'unsupported');
      const data = !refused.ok ? (refused.error.data as { supported?: string[] } | undefined) : undefined;
      assert.deepEqual([...(data?.supported ?? [])].sort(), ['autoAcceptEdits', 'supervised'], '告诉界面它能选什么');
      assert.equal(kernel.orchestrator.listThreads().length, 0, '没有建出线程');

      const chosen = await newThread(kernel, { commandId: 'c2', mode: 'autoAcceptEdits' });
      assert.equal(threadOf(kernel, chosen)?.mode, 'autoAcceptEdits');
      assert.equal(kernel.modules.permissions.threadMode(chosen)?.mode, 'autoAcceptEdits', '权限模块那边也记下了');

      // 不选就是监督（FR-PRM-02）。
      const byDefault = await newThread(kernel, { commandId: 'c3' });
      assert.equal(threadOf(kernel, byDefault)?.mode, 'supervised');
    } finally {
      kernel.close();
    }
  });

  it('FR-PRM-06 一档模式都不提供的驱动（终端型）：线程落在 Ruddan 这一侧的监督；要别的档如实拒绝', async () => {
    const { kernel } = bootAs('mode-terminal', PTY_CAPABILITIES);
    try {
      const threadId = await newThread(kernel, { mode: 'supervised' });
      assert.equal(threadOf(kernel, threadId)?.mode, 'supervised');
      // 这样的驱动没有可切的档：不假装切过去。
      const switched = await kernel.orchestrator.execute({ commandId: 'm1', type: 'thread.setMode', threadId, mode: 'auto' });
      assert.equal(codeOf(switched), 'unsupported');
      assert.equal(threadOf(kernel, threadId)?.mode, 'supervised');
      const other = await create(kernel, { commandId: 'c2', mode: 'auto' });
      assert.equal(codeOf(other), 'unsupported');
    } finally {
      kernel.close();
    }
  });
});

describe('审批请求经过权限模块裁决（FR-PRM-01、08；FR-SEC-15）', () => {
  it('自动放行只发生在一种情况下：自动接受编辑的模式、文件修改、且提供方说明了哪个选项是放行', async () => {
    const kernel = bootKernel(tempDir('auto-allow'));
    try {
      const threadId = await createThread(kernel);
      await kernel.orchestrator.execute({ commandId: 'mode', type: 'thread.setMode', threadId, mode: 'autoAcceptEdits' });
      await send(kernel, threadId, 's1', '你好');

      session(kernel)?.report(editRequest('edit-1'));
      assert.equal(session(kernel)?.received.at(-1), 'respond:edit-1:yes', '直接替人答复');
      assert.equal(threadOf(kernel, threadId)?.status, 'idle', '不进等待');
      assert.equal(kernel.orchestrator.openInboxItems().length, 0, '不建待办');
      const trail = eventsOf(kernel, threadId).find((event) => event.payload.type === 'inbox.resolved');
      assert.deepEqual(trail?.payload, {
        type: 'inbox.resolved',
        itemId: 'auto:edit-1',
        requestId: 'edit-1',
        resolution: { optionId: 'yes' },
        by: 'auto:autoAcceptEdits',
      });
      // 线程历史里的审批请求带着提供方给的选项语义，界面据此标出哪个是放行（FR-PRM-03）。
      const shown = eventsOf(kernel, threadId).find((event) => event.payload.type === 'permission.request');
      assert.ok(shown !== undefined && shown.payload.type === 'permission.request');
      assert.deepEqual(shown.payload.options, [
        { id: 'yes', label: '允许', behavior: 'allow' },
        { id: 'no', label: '拒绝', behavior: 'deny' },
      ]);

      // 自动处理的请求没有待办行，重复送达也不能再记一张卡或二次答复。
      session(kernel)?.report(editRequest('edit-1'));
      assert.equal(eventsOf(kernel, threadId).filter(event => event.payload.type === 'permission.request').length, 1);
      assert.equal(session(kernel)?.received.filter(message => message === 'respond:edit-1:yes').length, 1);

      // 提供方没说明该答哪个选项：即使在自动接受编辑的模式下也照样问人。
      session(kernel)?.report(editRequest('edit-2', { optionOutcomes: undefined }));
      assert.equal(threadOf(kernel, threadId)?.status, 'waiting');
      assert.deepEqual(kernel.orchestrator.openInboxItems().map((item) => item.requestId), ['edit-2']);
      // 审批卡上显示提供方给的确切内容（FR-INB-03）；没给语义的选项不标语义。
      const card = kernel.orchestrator.openInboxItems()[0];
      assert.deepEqual(card?.detail, { command: null, paths: ['src/a.js'], agentName: null, recommendedOptionId: null });
      assert.deepEqual(card?.options, [
        { id: 'yes', label: '允许' },
        { id: 'no', label: '拒绝' },
      ]);
      assert.deepEqual(kernel.modules.permissions.approvalDetails(threadId, 'edit-2'), { command: null, paths: ['src/a.js'], agentName: null });

      // 同样的模式下，执行命令类的请求也照样问人。
      session(kernel)?.report(editRequest('cmd-1', { kind: 'command', detail: { command: ['npm', 'test'], paths: null } }));
      assert.deepEqual(kernel.orchestrator.openInboxItems().map((item) => item.requestId), ['edit-2', 'cmd-1']);
      assert.deepEqual(kernel.modules.permissions.approvalDetails(threadId, 'cmd-1'), { command: ['npm', 'test'], paths: null, agentName: null });
      assert.deepEqual(session(kernel)?.received, ['write:你好', 'respond:edit-1:yes'], '替人只答复了那一条');
    } finally {
      kernel.close();
    }
  });

  it('FR-PRM-08 驱动做不到即时切换、线程空着：当场结束原来的会话，下一条消息按新模式重开并接着这段对话', async () => {
    const kernel = bootKernel(tempDir('mode-tighten'));
    try {
      const threadId = await newThread(kernel, { mode: 'autoAcceptEdits' });
      await send(kernel, threadId, 's1', '你好');
      session(kernel)?.report({ type: 'session.ready', sessionId: 'provider-session-1' });
      session(kernel)?.report(editRequest('e1'));
      assert.equal(session(kernel)?.received.at(-1), 'respond:e1:yes', '原来的会话里，文件修改被自动放行');

      const switched = await kernel.orchestrator.execute({ commandId: 'm1', type: 'thread.setMode', threadId, mode: 'supervised' });
      assert.ok(switched.ok, JSON.stringify(switched));
      assert.ok(switched.warning !== null && switched.warning.includes('重新启动'), '如实告诉用户：原来的进程结束了，下一条消息会重启');
      assert.equal(kernel.runner.has(threadId), false);
      assert.equal(threadOf(kernel, threadId)?.statusReason, 'restart:mode-change', '写明是因为切换模式，不写成“被信号杀死”');
      assert.ok(
        eventsOf(kernel, threadId).some((event) => event.payload.type === 'thread.mode' && event.payload.mode === 'supervised'),
        '切换也是一条事件',
      );
      assert.deepEqual(kernel.modules.permissions.audit(threadId).map((entry) => entry.action), [
        'mode-set',
        'requested',
        'auto-allowed',
        'mode-changed',
      ]);

      await send(kernel, threadId, 's2', '继续');
      assert.equal(session(kernel, 1)?.input.mode, 'supervised', '重开的会话按新模式启动');
      assert.equal(session(kernel, 1)?.input.resumeSessionId, 'provider-session-1', '带着提供方的会话标识重开');
      session(kernel, 1)?.report(editRequest('e2'));
      assert.equal(threadOf(kernel, threadId)?.status, 'waiting', '现在同样的文件修改也要问人');
      assert.deepEqual(session(kernel, 1)?.received, ['write:继续'], '没有替人答复');
    } finally {
      kernel.close();
    }
  });

  it('FR-PRM-08 这一轮还在跑的时候不打断：Ruddan 这一侧立刻按新模式裁决，这一轮结束后自动重启', async () => {
    const kernel = bootKernel(tempDir('mode-busy'));
    try {
      const threadId = await newThread(kernel, { mode: 'fullAccess' });
      await send(kernel, threadId, 's1', 'hang');
      session(kernel)?.report({ type: 'session.ready', sessionId: 'provider-session-1' });

      const switched = await kernel.orchestrator.execute({ commandId: 'm1', type: 'thread.setMode', threadId, mode: 'supervised' });
      assert.ok(switched.ok, JSON.stringify(switched));
      assert.ok(switched.warning !== null && switched.warning.includes('这一轮结束后'), '如实告诉用户什么时候重启');
      assert.equal(kernel.runner.has(threadId), true, '正在跑的这一轮没有被打断');
      assert.equal(threadOf(kernel, threadId)?.status, 'running');
      assert.equal(kernel.modules.permissions.currentMode(threadId, { projectRoot: null, capabilities: FAKE_CAPABILITIES }), 'supervised');

      session(kernel)?.finishTurn();
      assert.equal(kernel.runner.has(threadId), false, '这一轮一结束就重启');
      assert.equal(threadOf(kernel, threadId)?.statusReason, 'restart:mode-change');
      assert.deepEqual(session(kernel)?.received, ['write:hang'], '原来的会话里没有多送任何东西');

      await send(kernel, threadId, 's2', '接着做');
      assert.equal(session(kernel, 1)?.input.mode, 'supervised');
      assert.equal(session(kernel, 1)?.input.resumeSessionId, 'provider-session-1');
    } finally {
      kernel.close();
    }
  });

  it('FR-PRM-08 驱动能即时切换时：新档立刻交给它，会话不重启', async () => {
    const kernel = bootKernel(tempDir('mode-live'), new Map<string, ProviderAdapter>([['fake', new SwitchableAdapter()]]));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', '你好');
      const switched = await kernel.orchestrator.execute({ commandId: 'm1', type: 'thread.setMode', threadId, mode: 'auto' });
      assert.ok(switched.ok, JSON.stringify(switched));
      assert.equal(switched.warning, null);
      assert.deepEqual((session(kernel) as SwitchableSession | undefined)?.modes, ['auto']);
      assert.equal(kernel.adapter?.sessions.length, 1, '没有重启');
      assert.equal(threadOf(kernel, threadId)?.mode, 'auto');
    } finally {
      kernel.close();
    }
  });

  it('FR-PRV-06 提供方自己撤回了一条请求：待办跟着撤回，留痕写明是提供方撤的；别的请求不受影响', async () => {
    const kernel = bootKernel(tempDir('cancel'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', 'ask-permission');
      session(kernel)?.report(editRequest('edit-1'));
      assert.deepEqual(kernel.orchestrator.openInboxItems().map((item) => item.requestId), ['req-1-1', 'edit-1']);
      assert.equal(threadOf(kernel, threadId)?.status, 'waiting');
      const withdrawnId = kernel.orchestrator.openInboxItems().find((item) => item.requestId === 'req-1-1')?.id;

      session(kernel)?.report({ type: 'request.cancelled', requestId: 'req-1-1' });
      assert.deepEqual(kernel.orchestrator.openInboxItems().map((item) => item.requestId), ['edit-1'], '只撤回那一条');
      assert.equal(threadOf(kernel, threadId)?.status, 'waiting', '还有一条等着人，线程仍在等待');
      const withdrawn = eventsOf(kernel, threadId).find((event) => event.payload.type === 'inbox.resolved');
      assert.deepEqual(withdrawn?.payload, {
        type: 'inbox.resolved',
        itemId: withdrawnId,
        requestId: 'req-1-1',
        resolution: { text: 'provider-cancelled' },
        by: 'provider',
      });
      const late = await kernel.orchestrator.execute({ commandId: 'late', type: 'thread.respond', threadId, requestId: 'req-1-1', response: { optionId: 'allow' } });
      assert.equal(codeOf(late), 'not_found', '撤回的请求不能再答');

      session(kernel)?.report({ type: 'request.cancelled', requestId: 'edit-1' });
      assert.equal(kernel.orchestrator.openInboxItems().length, 0);
      assert.equal(threadOf(kernel, threadId)?.status, 'running', '没有请求等着人了，线程回到进行中');
      assert.deepEqual(kernel.modules.permissions.audit(threadId).filter((entry) => entry.action === 'cancelled').map((entry) => entry.actor), [
        'provider-cancelled',
        'provider-cancelled',
      ]);
      assert.deepEqual(session(kernel)?.received, ['write:ask-permission'], '撤回不产生任何送往提供方的答复');

      // 不是错误的提示进线程历史，不冒充错误。
      session(kernel)?.report({ type: 'notice', message: '没能续接上，改为新会话' });
      assert.ok(eventsOf(kernel, threadId).some((event) => event.payload.type === 'notice' && event.payload.message === '没能续接上，改为新会话'));
      assert.equal(eventsOf(kernel, threadId).some((event) => event.payload.type === 'error'), false);
    } finally {
      kernel.close();
    }
  });

  it('FR-SEC-15 答复一条审批会留下留痕；伪造的选项被拒绝；答过的不能答第二遍', async () => {
    const kernel = bootKernel(tempDir('audit'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', 'ask-permission');
      const itemId = kernel.orchestrator.openInboxItems()[0]?.id ?? '';
      const forged = await kernel.orchestrator.execute({ commandId: 'r0', type: 'inbox.respond', itemId, response: { optionId: 'allow-always' } });
      assert.equal(codeOf(forged), 'invalid_params');

      const answered = await kernel.orchestrator.execute({ commandId: 'r1', type: 'inbox.respond', itemId, response: { optionId: 'allow' } });
      assert.ok(answered.ok, JSON.stringify(answered));
      const decided = kernel.modules.permissions.audit(threadId).filter((entry) => entry.requestId === 'req-1-1' && entry.actorKind === 'user');
      assert.equal(decided.length, 1, '权限模块记下了这次答复：谁、何时、答了什么');
      assert.equal(decided[0]?.optionId, 'allow');
      assert.equal(decided[0]?.mode, 'supervised');

      const again = await kernel.orchestrator.execute({ commandId: 'r2', type: 'inbox.respond', itemId, response: { optionId: 'deny' } });
      assert.equal(codeOf(again), 'conflict');
      assert.deepEqual(session(kernel)?.received, ['write:ask-permission', 'respond:req-1-1:allow']);
    } finally {
      kernel.close();
    }
  });
});

describe('追问与排队（FR-THR-04、12、14）', () => {
  it('FR-THR-12 回合进行中发来的消息排到下一回合，回合结束后按先后顺序送出，各自开启新一轮', async () => {
    const kernel = bootKernel(tempDir('queue'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', 'hang');
      assert.equal(threadOf(kernel, threadId)?.status, 'running');
      assert.ok((await send(kernel, threadId, 's2', '第二条')).ok);
      assert.ok((await send(kernel, threadId, 's3', '第三条')).ok);
      assert.deepEqual(session(kernel)?.received, ['write:hang'], '回合没结束，不往会话里塞');

      session(kernel)?.finishTurn();
      assert.deepEqual(session(kernel)?.received, ['write:hang', 'write:第二条', 'write:第三条'], '按先后顺序，一条不少');
      const turns = eventsOf(kernel, threadId).flatMap((event) => (event.payload.type === 'turn.started' ? [event.payload.turnId] : []));
      assert.deepEqual(turns, ['1', '2', '3']);
      const messages = eventsOf(kernel, threadId).flatMap((event) => (event.payload.type === 'user.message' ? [event.payload.followUp] : []));
      assert.deepEqual(messages, ['send', 'queue', 'queue']);
      assert.equal(threadOf(kernel, threadId)?.status, 'idle');
    } finally {
      kernel.close();
    }
  });

  it('FR-THR-12 提供方不支持插话时引导被如实拒绝，排队仍然可以；支持时引导立刻送出，且不另算一轮', async () => {
    const plain = bootKernel(tempDir('steer-no'));
    try {
      const threadId = await createThread(plain);
      await send(plain, threadId, 's1', 'hang');
      const steer = await send(plain, threadId, 's2', '插一句', { followUp: 'steer' });
      assert.equal(codeOf(steer), 'unsupported');
      assert.equal(
        eventsOf(plain, threadId).some((event) => event.payload.type === 'user.message' && event.payload.text === '插一句'),
        false,
        '拒绝的指令不留痕',
      );
      assert.ok((await send(plain, threadId, 's3', '排到下一轮', { followUp: 'queue' })).ok);
      assert.deepEqual(session(plain)?.received, ['write:hang']);
    } finally {
      plain.close();
    }

    const { kernel, backing } = bootAs('steer-yes', { ...FAKE_CAPABILITIES, supportsSteer: true });
    try {
      const threadId = await newThread(kernel);
      await send(kernel, threadId, 's1', 'hang');
      assert.ok((await send(kernel, threadId, 's2', '插一句', { followUp: 'steer' })).ok);
      assert.deepEqual(backing.sessions[0]?.received, ['write:hang', 'write:插一句'], '能插话的提供方上，引导立刻送出');
      const started = eventsOf(kernel, threadId).flatMap((event) => (event.payload.type === 'turn.started' ? [event.payload.turnId] : []));
      assert.deepEqual(started, ['1'], '插进当前这一轮，不另算一轮');
    } finally {
      kernel.close();
    }
  });

  it('FR-THR-04 重试：最近送出的那条消息原样再排一次；没送出过就没有可重试的', async () => {
    const kernel = bootKernel(tempDir('retry'));
    try {
      const threadId = await createThread(kernel);
      const nothing = await kernel.orchestrator.execute({ commandId: 'r0', type: 'thread.retry', threadId });
      assert.equal(codeOf(nothing), 'not_found');

      await send(kernel, threadId, 's1', '再来一次');
      const retried = await kernel.orchestrator.execute({ commandId: 'r1', type: 'thread.retry', threadId });
      assert.ok(retried.ok, JSON.stringify(retried));
      assert.deepEqual(session(kernel)?.received, ['write:再来一次', 'write:再来一次'], '空闲时直接送出的消息也能重试');
      const resent = eventsOf(kernel, threadId).filter((event) => event.payload.type === 'user.message');
      assert.equal(resent.length, 2);
      assert.equal(resent[1]?.payload.type === 'user.message' ? resent[1].payload.messageId : '', 'r1');
    } finally {
      kernel.close();
    }
  });

  it('FR-THR-14 同一条消息重复提交只生效一次', async () => {
    const kernel = bootKernel(tempDir('idempotent'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 'same', 'hang');
      const again = await send(kernel, threadId, 'same', 'hang');
      assert.ok(again.ok);
      assert.deepEqual(session(kernel)?.received, ['write:hang'], '智能体只收到一条');
      assert.equal(kernel.modules.threads.queue.pending(threadId).length, 0);
    } finally {
      kernel.close();
    }
  });
});

describe('项目、工作树与检查点（FR-THR-01、02；FR-WS-05、08、11）', () => {
  it('FR-THR-01、02 关联项目的线程记下项目，工作目录就是项目根；临时线程没有项目', async () => {
    const dir = tempDir('project');
    const repo = makeRepo(dir);
    const kernel = bootKernel(dir);
    try {
      const root = realpathSync(repo);
      const linked = await newThread(kernel, { projectRoot: repo });
      const thread = threadOf(kernel, linked);
      assert.equal(thread?.projectId, root, '项目的标识就是它根目录的真实路径');
      assert.equal(thread?.cwd, root);
      assert.equal(thread?.projectTitle, 'repo');
      assert.equal(thread?.workspace, 'root');
      assert.deepEqual(kernel.modules.projects.list().map((project) => project.root), [root]);

      const loose = threadOf(kernel, await newThread(kernel, { commandId: 'c2' }));
      assert.equal(loose?.projectId, null);
      assert.equal(loose?.projectTitle, null);

      const nowhere = await create(kernel, { commandId: 'c3', projectRoot: join(dir, '不存在') });
      assert.equal(codeOf(nowhere), 'invalid_params');
      assert.equal(kernel.modules.projects.list().length, 1, '不存在的目录不会被登记成项目');
    } finally {
      kernel.close();
    }
  });

  it('FR-WS-05 回合结束后存检查点：改过的仓库里多出一条检查点，用户的分支上没有新提交；不在仓库里的目录不算失败', async () => {
    const dir = tempDir('checkpoint');
    const repo = makeRepo(dir);
    const kernel = bootKernel(dir);
    try {
      const threadId = await newThread(kernel, { projectRoot: repo });
      await send(kernel, threadId, 's1', '没有改动');
      assert.equal(kernel.orchestrator.checkpoints(threadId).length, 0, '没有变化就不存');

      // 普通文本由假驱动同步结束。下一轮必须保持运行，才能在真正的结束事件前改动文件。
      await send(kernel, threadId, 's2', 'hang');
      write(join(repo, 'src/a.js'), 'console.log(2)\n');
      session(kernel)?.finishTurn();
      assert.deepEqual(kernel.orchestrator.checkpoints(threadId).map((checkpoint) => checkpoint.seq), [1]);
      const saved = eventsOf(kernel, threadId).find((event) => event.payload.type === 'checkpoint.saved');
      assert.deepEqual(saved?.payload, { type: 'checkpoint.saved', checkpointId: '1', turnId: '2' });
      session(kernel)?.finishTurn();
      assert.equal(kernel.orchestrator.checkpoints(threadId).length, 1, '重复结束不能生成额外的检查点');
      assert.equal(git(repo, ['rev-list', '--count', 'HEAD']).trim(), '1', '检查点存成隐藏引用，不向用户的分支加提交');

      const loose = await newThread(kernel, { commandId: 'c2' });
      await send(kernel, loose, 'l1', '临时线程');
      const looseEvents = eventsOf(kernel, loose);
      assert.equal(looseEvents.some((event) => event.payload.type === 'checkpoint.saved'), false);
      assert.equal(looseEvents.some((event) => event.payload.type === 'error'), false, '不在仓库里不是错误');
    } finally {
      kernel.close();
    }
  });

  it('FR-WS-08、11 没经人批准的安装命令不执行：智能体不启动，命令原样告诉用户；批准后才安装并启动', async () => {
    const dir = tempDir('install');
    const repo = makeRepo(dir);
    const script = "require('node:fs').writeFileSync('installed.txt', 'ok')";
    write(join(repo, 'marina.json'), JSON.stringify({ install: [process.execPath, '-e', script] }));
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', '声明安装命令']);
    const kernel = bootKernel(dir);
    try {
      const threadId = await newThread(kernel, { projectRoot: repo, worktree: 'new' });
      const thread = threadOf(kernel, threadId);
      const worktree = thread?.cwd ?? '';
      assert.equal(thread?.workspace, 'worktree');
      assert.notEqual(worktree, realpathSync(repo), '线程跑在它自己的工作树里');
      assert.ok(typeof thread?.branch === 'string' && thread.branch.startsWith('marina/'), `分支名：${thread?.branch ?? ''}`);

      assert.ok((await send(kernel, threadId, 's1', '你好')).ok, '消息先被接受');
      await waitFor(() => threadOf(kernel, threadId)?.statusReason === 'install-not-approved', '等安装的结果');
      assert.equal(kernel.adapter?.sessions.length, 0, '安装没批准，智能体没有启动');
      assert.equal(existsSync(join(worktree, 'installed.txt')), false, '命令没有被执行');
      const told = eventsOf(kernel, threadId).find((event) => event.payload.type === 'error');
      assert.ok(told !== undefined && told.payload.type === 'error' && told.payload.message.includes(script), '把那条命令原样告诉了用户');
      assert.ok(
        eventsOf(kernel, threadId).some((event) => event.payload.type === 'message.delivery' && event.payload.state === 'failed'),
        '这条消息如实标成没有送达',
      );

      const other = await newThread(kernel, { commandId: 'c2' });
      await send(kernel, other, 'o1', '我照常');
      assert.deepEqual(kernel.adapter?.sessions[0]?.received, ['write:我照常'], '别的线程照常启动');

      const root = realpathSync(repo);
      const config = kernel.modules.workspace.loadConfig(root);
      assert.ok(config.ok && config.config.install !== null);
      kernel.modules.workspace.approveCommand({ projectRoot: root, kind: 'install', command: config.ok && config.config.install !== null ? config.config.install : [] });
      assert.ok((await send(kernel, threadId, 's2', '你好')).ok);
      await waitFor(() => kernel.adapter?.sessions.some((candidate) => candidate.received.includes('write:你好')) === true, '安装完成后启动');
      assert.equal(existsSync(join(worktree, 'installed.txt')), true, '批准之后安装命令才执行');
    } finally {
      kernel.close();
    }
  });
});

describe('线程的置顶、归档与闲置回收（FR-THR-04、07、08）', () => {
  it('FR-THR-04 置顶留下事件；归档的线程不在列表里、会话被结束、不能再发消息；可以取消归档', async () => {
    const kernel = bootKernel(tempDir('archive'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', '你好');
      assert.ok((await kernel.orchestrator.execute({ commandId: 'p1', type: 'thread.pin', threadId, pinned: true })).ok);
      assert.equal(threadOf(kernel, threadId)?.isPinned, true);
      assert.ok(eventsOf(kernel, threadId).some((event) => event.payload.type === 'thread.pinned' && event.payload.pinned === true));

      assert.ok((await kernel.orchestrator.execute({ commandId: 'a1', type: 'thread.archive', threadId })).ok);
      assert.equal(kernel.orchestrator.listThreads().length, 0);
      assert.equal(kernel.orchestrator.listThreads(true).length, 1, '记录还在，只是默认不列出');
      assert.equal(session(kernel)?.alive, false);
      assert.equal(kernel.runner.has(threadId), false);
      const archived = await send(kernel, threadId, 's2', '归档之后');
      assert.equal(codeOf(archived), 'conflict');

      assert.ok((await kernel.orchestrator.execute({ commandId: 'a2', type: 'thread.archive', threadId, archived: false })).ok);
      assert.equal(kernel.orchestrator.listThreads().length, 1);
      assert.ok(eventsOf(kernel, threadId).some((event) => event.payload.type === 'thread.unarchived'));
      assert.ok((await send(kernel, threadId, 's3', '回来了')).ok, '取消归档后可以接着用');
    } finally {
      kernel.close();
    }
  });

  it('FR-THR-08 会话闲置太久被回收：线程记录保留，原因写明是回收，下一条消息重新启动会话', async () => {
    const kernel = bootKernel(tempDir('reclaim'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', '你好');
      assert.equal(kernel.runner.has(threadId), true, '回合结束后会话还活着');
      kernel.orchestrator.startIdleReclaim();
      kernel.modules.threads.setIdlePolicy(60_000);
      const snapshot = () => kernel.orchestrator.activitySnapshot();

      assert.deepEqual(kernel.modules.threads.reclaimer.tick(snapshot(), Date.now() + 30_000), [], '还没到点');
      const due = kernel.modules.threads.reclaimer.tick(snapshot(), Date.now() + 61_000);
      assert.deepEqual(due.map((decision) => decision.threadId), [threadId]);

      assert.equal(kernel.runner.has(threadId), false);
      assert.equal(threadOf(kernel, threadId)?.status, 'idle');
      assert.equal(threadOf(kernel, threadId)?.statusReason, 'reclaimed:idle', '不写成“被信号杀死”');
      assert.equal(threadOf(kernel, threadId)?.isArchived, false);
      assert.ok(eventsOf(kernel, threadId).some((event) => event.payload.type === 'session.exited'), '回收也是一条事件');

      assert.ok((await send(kernel, threadId, 's2', '继续')).ok);
      assert.deepEqual(kernel.adapter?.sessions[1]?.received, ['write:继续'], '下一条消息重新启动了会话');
    } finally {
      kernel.close();
    }
  });

  it('FR-THR-08 有后台任务或待审批时不回收', async () => {
    const kernel = bootKernel(tempDir('reclaim-busy'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', 'hang');
      const active = session(kernel);
      active?.report({ type: 'background.started', taskId: 'bg-1', name: '跑测试' });
      active?.finishTurn();
      kernel.modules.threads.setIdlePolicy(60_000);
      const snapshot = () => kernel.orchestrator.activitySnapshot();
      const far = Date.now() + 120_000;

      // 回合结束了，但后台任务还在跑：不算闲。
      assert.deepEqual(kernel.modules.threads.reclaimer.tick(snapshot(), far), []);
      active?.report({ type: 'background.ended', taskId: 'bg-1' });

      const waiting = await createThread(kernel, 'create-2');
      await send(kernel, waiting, 'w1', 'ask-permission');
      assert.equal(threadOf(kernel, waiting)?.status, 'waiting');
      assert.deepEqual(kernel.modules.threads.reclaimer.tick(snapshot(), far).map((decision) => decision.threadId), [threadId], '等人审批的那个不回收');
      assert.equal(kernel.runner.has(waiting), true);
    } finally {
      kernel.close();
    }
  });
});

describe('线程恢复（FR-THR-07）', () => {
  it('提供方公布了自己的会话标识：存下来，重新启动会话时原样带回', async () => {
    const kernel = bootKernel(tempDir('resume'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', '你好');
      assert.equal(session(kernel)?.input.resumeSessionId, null, '新会话不带标识');
      const before = eventsOf(kernel, threadId).length;
      session(kernel)?.report({ type: 'session.ready', sessionId: 'provider-session-1' });
      assert.equal(kernel.store.getThreadSpec(threadId)?.resumeSessionId, 'provider-session-1');
      assert.equal(eventsOf(kernel, threadId).length, before, '它不是给人看的事件，不进线程历史');

      kernel.orchestrator.endSession(threadId, 'reclaimed:idle');
      await send(kernel, threadId, 's2', '接着上次');
      assert.equal(session(kernel, 1)?.input.resumeSessionId, 'provider-session-1');
      assert.equal(session(kernel, 1)?.input.mode, 'supervised');
    } finally {
      kernel.close();
    }
  });
});
