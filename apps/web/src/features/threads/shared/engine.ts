/**
 * 线程打桩共用的回合模拟（纯逻辑，不依赖 React 与 DOM）。
 *
 * 一个回合按脚本推进；遇到审批就停下，线程进入等待中，等收件箱那边处理后再接着跑。停止立刻生效。
 * 停止、重试、排队、引导、幂等都从这里走，行为尽量贴近需求文档 6.4（线程）与 6.5（权限与审批）。
 * 终端型提供方（输出是原始终端的那些）没有结构化的回合：发出去的话直接写进它的终端，由那个程序自己管权限。
 *
 * 相对路径 import 一律带扩展名。
 */
import {
  TransportError,
  type ChangePackage,
  type Checkpoint,
  type PermissionMode,
  type StubContext,
  type StubInboxRecord,
  type StubResolution,
  type StubWorld,
  type ThreadEventPayload,
  type ThreadSummary,
  type TransportParams,
  type TransportResult,
} from '../../../lib/transport.ts';
import { APPROVAL_OPTIONS } from '../../../lib/stub/world.ts';
import { decodeBase64, encodeBase64 } from './bytes.ts';
import {
  DECIDED_BY,
  accepted,
  addInboxItem,
  appendEvent,
  dismissInboxItem,
  inboxChanged,
  isGranted,
  onInboxResolved,
  pendingOf,
  requireThread,
  resolveInboxItem,
  setThreadStatus,
} from './bridge.ts';
import { buildSampleChange, targetPathFor } from './sampleChange.ts';
import { recordTerminalOutput } from './terminalStore.ts';

export interface EngineOptions {
  /** 默认 setTimeout；测试里换成同步执行。 */
  schedule?: (fn: () => void, delayMs: number) => unknown;
  /** 脚本每一步之间的延迟，默认 450 毫秒。 */
  stepMs?: number;
}

export interface ThreadEngine {
  get(params: TransportParams<'thread.get'>, ctx: StubContext): TransportResult<'thread.get'>;
  history(params: TransportParams<'thread.history'>, ctx: StubContext): TransportResult<'thread.history'>;
  send(params: TransportParams<'thread.send'>, ctx: StubContext): TransportResult<'thread.send'>;
  steer(params: TransportParams<'thread.steer'>, ctx: StubContext): TransportResult<'thread.steer'>;
  respond(params: TransportParams<'thread.respond'>, ctx: StubContext): TransportResult<'thread.respond'>;
  stop(params: TransportParams<'thread.stop'>, ctx: StubContext): TransportResult<'thread.stop'>;
  retry(params: TransportParams<'thread.retry'>, ctx: StubContext): TransportResult<'thread.retry'>;
  setMode(params: TransportParams<'thread.setMode'>, ctx: StubContext): TransportResult<'thread.setMode'>;
  archive(params: TransportParams<'thread.archive'>, ctx: StubContext): TransportResult<'thread.archive'>;
  pin(params: TransportParams<'thread.pin'>, ctx: StubContext): TransportResult<'thread.pin'>;
  cancelFollowUps(params: TransportParams<'thread.followUp.cancel'>, ctx: StubContext): TransportResult<'thread.followUp.cancel'>;
  revert(params: TransportParams<'checkpoint.revert'>, ctx: StubContext): TransportResult<'checkpoint.revert'>;
  /** 新工作树准备完毕：线程进入空闲，准备期间排队的消息接着发（FR-WS-11）。 */
  completeSetup(ctx: StubContext, thread: ThreadSummary): void;
  /** 等所有进行中的回合跑完。测试用。 */
  whenIdle(): Promise<void>;
}

type Step =
  | { kind: 'emit'; delayMs: number; payload: ThreadEventPayload }
  /** 停下来等审批；批准后接着跑剩下的步骤。 */
  | { kind: 'approval'; delayMs: number; summary: string; command: string[] | null; paths: string[] | null }
  /** 往智能体所在的终端写一帧输出。 */
  | { kind: 'terminal'; delayMs: number; text: string }
  | { kind: 'finish'; delayMs: number };

interface QueuedMessage {
  text: string;
  messageId: string;
}

interface WorldState {
  active: Map<string, { turnId: string; cancelled: boolean }>;
  /** 停在审批上的回合：requestId 对应那条待办，rest 是批准后要接着跑的步骤。 */
  open: Map<string, { turnId: string; requestId: string; rest: Step[] }>;
  queued: Map<string, QueuedMessage[]>;
  /** 已收到的消息标识，用来去重（FR-THR-14）。 */
  seen: Set<string>;
  /** 在这个线程里选过“都允许”。 */
  sessionAllowed: Set<string>;
  lastPrompt: Map<string, string>;
  counters: { approval: number; review: number; message: number };
  idleWaiters: Set<() => void>;
}

const watched = new WeakSet<StubWorld>();
const states = new WeakMap<StubWorld, WorldState>();

const defaultSchedule = (fn: () => void, delayMs: number): unknown => setTimeout(fn, delayMs);

/** “这个线程里都允许”是演示提供方自己的一个选项；选了它，这个线程里之后的审批不再问人。 */
const SESSION_ALLOW_OPTION = 'opt-allow-session';

/** 智能体运行验证命令时终端上的输出。 */
const TEST_OUTPUT = [
  '$ npm test',
  '',
  '> marina@0.0.1 test',
  '> node --test "src/**/*.test.ts"',
  '',
  '✔ dry run 不执行任务 (1.2ms)',
  '',
  'ℹ tests 1',
  'ℹ pass 1',
  'ℹ fail 0',
  '',
  '$ ',
  '',
].join('\n');

function getState(world: StubWorld): WorldState {
  let state = states.get(world);
  if (!state) {
    state = {
      active: new Map(),
      open: new Map(),
      queued: new Map(),
      seen: new Set(),
      sessionAllowed: new Set(),
      lastPrompt: new Map(),
      counters: { approval: 0, review: 0, message: 0 },
      idleWaiters: new Set(),
    };
    states.set(world, state);
  }
  return state;
}

/** 输出是原始终端的提供方：没有结构化的回合、审批与提问，画面都在终端里。 */
function isTerminal(thread: ThreadSummary): boolean {
  return thread.provider.capabilities.output === 'terminal';
}

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 24 ? `${flat.slice(0, 24)}…` : flat;
}

/** 提供方不支持的档位回落到监督（FR-PRM-06）。 */
function effectiveMode(thread: ThreadSummary): PermissionMode {
  return thread.provider.capabilities.permissionModes.includes(thread.mode) ? thread.mode : 'supervised';
}

function keywordOf(prompt: string): string {
  return excerpt(prompt).slice(0, 16);
}

/** 回合标识在线程内编号：已经有几个回合开始过，这一个就是第几个加一。 */
function nextTurnId(world: StubWorld, threadId: string): string {
  const started = (world.events[threadId] ?? []).filter((event) => event.payload.type === 'turn.started').length;
  return `turn-${started + 1}`;
}

function lastTurnId(world: StubWorld, threadId: string): string {
  const events = world.events[threadId] ?? [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const payload = events[index]?.payload;
    if (payload?.type === 'turn.started') return payload.turnId;
  }
  return 'turn-1';
}

function lastTurnEnd(world: StubWorld, threadId: string): { turnId: string; reason: string } | null {
  const events = world.events[threadId] ?? [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const payload = events[index]?.payload;
    if (payload?.type === 'turn.end') return { turnId: payload.turnId, reason: payload.reason };
  }
  return null;
}

// ---- 脚本 ----

function searchSteps(turnId: string, prompt: string, stepMs: number): Step[] {
  return [
    { kind: 'emit', delayMs: stepMs, payload: { type: 'text.delta', text: '收到。我先看一下相关的代码。' } },
    {
      kind: 'emit',
      delayMs: stepMs,
      payload: { type: 'tool.call', callId: `${turnId}-search`, name: 'search', summary: '搜索相关实现', input: `关键词：${keywordOf(prompt)}` },
    },
    {
      kind: 'emit',
      delayMs: stepMs,
      payload: {
        type: 'tool.result',
        callId: `${turnId}-search`,
        ok: true,
        summary: '找到 2 处相关实现',
        outputPreview: 'src/work/runner.ts:12\nsrc/work/runner.ts:48',
        durationMs: 180,
      },
    },
  ];
}

/** 监督模式下改文件之前要批准（FR-PRM-01）。 */
function editApproval(prompt: string, stepMs: number): Step {
  const target = targetPathFor(prompt);
  return { kind: 'approval', delayMs: stepMs, summary: `修改 ${target}`, command: null, paths: [target, target.replace(/\.ts$/, '.test.ts')] };
}

function editSteps(turnId: string, prompt: string, stepMs: number): Step[] {
  const target = targetPathFor(prompt);
  return [
    { kind: 'emit', delayMs: stepMs, payload: { type: 'tool.call', callId: `${turnId}-edit`, name: 'edit', summary: `修改 ${target}`, input: null } },
    {
      kind: 'emit',
      delayMs: stepMs,
      payload: { type: 'tool.result', callId: `${turnId}-edit`, ok: true, summary: '新增 19 行，删除 3 行', outputPreview: null, durationMs: 95 },
    },
    { kind: 'emit', delayMs: stepMs, payload: { type: 'text.delta', text: '改好了，接下来运行验证。' } },
  ];
}

/** 监督与“自动接受编辑”两档下，运行命令之前要批准（FR-PRM-01）。 */
function commandApproval(stepMs: number): Step {
  return { kind: 'approval', delayMs: stepMs, summary: '运行验证：npm test', command: ['npm', 'test'], paths: null };
}

function commandSteps(turnId: string, stepMs: number): Step[] {
  return [
    {
      kind: 'emit',
      delayMs: stepMs,
      payload: { type: 'tool.call', callId: `${turnId}-run`, name: 'bash', summary: '运行验证：npm test', input: 'npm test' },
    },
    { kind: 'terminal', delayMs: stepMs, text: TEST_OUTPUT },
    {
      kind: 'emit',
      delayMs: stepMs,
      payload: {
        type: 'tool.result',
        callId: `${turnId}-run`,
        ok: true,
        summary: '1 个测试通过，0 个失败',
        outputPreview: TEST_OUTPUT,
        durationMs: 18_900,
      },
    },
  ];
}

const finishStep = (stepMs: number): Step => ({ kind: 'finish', delayMs: stepMs });

function fullTurnSteps(thread: ThreadSummary, turnId: string, prompt: string, stepMs: number): Step[] {
  const mode = effectiveMode(thread);
  const steps: Step[] = [...searchSteps(turnId, prompt, stepMs)];
  if (mode === 'supervised') steps.push(editApproval(prompt, stepMs));
  steps.push(...editSteps(turnId, prompt, stepMs));
  if (mode === 'supervised' || mode === 'autoAcceptEdits') steps.push(commandApproval(stepMs));
  steps.push(...commandSteps(turnId, stepMs), finishStep(stepMs));
  return steps;
}

/** 种子里停在“等待批准运行命令”的线程：批准后把验证跑完。 */
function afterApprovalSteps(turnId: string, stepMs: number): Step[] {
  return [...commandSteps(turnId, stepMs), finishStep(stepMs)];
}

/** 种子里停在“等待回答”的线程：把答复记下来，接着把活干完。 */
function afterAnswerSteps(thread: ThreadSummary, turnId: string, stepMs: number): Step[] {
  const prompt = thread.title;
  const steps: Step[] = [{ kind: 'emit', delayMs: stepMs, payload: { type: 'text.delta', text: '明白，按这个来。' } }];
  if (effectiveMode(thread) === 'supervised') steps.push(editApproval(prompt, stepMs));
  steps.push(...editSteps(turnId, prompt, stepMs), finishStep(stepMs));
  return steps;
}

/** 终端型提供方：发出去的话就像敲进那个程序里，它的回应直接出现在终端上。 */
function terminalSteps(text: string, stepMs: number): Step[] {
  return [
    { kind: 'terminal', delayMs: stepMs, text: `${text}\r\n` },
    { kind: 'terminal', delayMs: stepMs, text: '\r\n收到。我先看一下相关的文件……\r\n\r\n' },
    { kind: 'terminal', delayMs: stepMs, text: '  src/work/runner.ts\r\n  src/work/runner.test.ts\r\n\r\n> ' },
  ];
}

// ---- 引擎 ----

export function createEngine(world: StubWorld, options: EngineOptions = {}): ThreadEngine {
  const schedule = options.schedule ?? defaultSchedule;
  const stepMs = options.stepMs ?? 450;
  const state = getState(world);

  const wait = (delayMs: number): Promise<void> =>
    new Promise((resolve) => {
      schedule(() => resolve(), delayMs);
    });

  function setState(
    ctx: StubContext,
    thread: ThreadSummary,
    status: ThreadSummary['status'],
    reason: string | null,
    waitingFor: ThreadSummary['waitingFor'],
  ): void {
    setThreadStatus(thread, status, reason, waitingFor, ctx.now());
    appendEvent(ctx, thread, { type: 'thread.state', status, reason });
    ctx.push({ type: 'thread.changed', threadId: thread.id });
  }

  function writeTerminal(ctx: StubContext, thread: ThreadSummary, text: string): void {
    if (!isTerminal(thread)) return;
    recordTerminalOutput(ctx.world, thread.id, 'agent', decodeBase64(encodeBase64(text)));
    ctx.push({
      type: 'terminal.output',
      threadId: thread.id,
      session: 'agent',
      dataBase64: encodeBase64(text),
      foregroundPgid: 4242,
    });
  }

  function addCheckpoint(ctx: StubContext, thread: ThreadSummary, turnId: string): Checkpoint {
    let list = ctx.world.checkpoints[thread.id];
    if (!list) {
      list = [{ id: `cp-${thread.id}-base`, seq: 1, threadId: thread.id, turnId: null, label: '起点', createdAt: thread.createdAt, isBase: true }];
      ctx.world.checkpoints[thread.id] = list;
    }
    const checkpoint: Checkpoint = {
      id: `cp-${thread.id}-${list.length + 1}`,
      seq: list.length + 1,
      threadId: thread.id,
      turnId,
      label: `第 ${list.length} 回合`,
      createdAt: ctx.now(),
      isBase: false,
    };
    list.push(checkpoint);
    return checkpoint;
  }

  /** 线程就绪即产生一条“待审查”待办；同一线程只留一条（FR-INB-01、05）。 */
  function addReviewItem(ctx: StubContext, thread: ThreadSummary, pkg: ChangePackage): void {
    if (pendingOf(ctx.world, thread.id, 'review')) return;
    state.counters.review += 1;
    const checks = pkg.evidence.checks;
    const seconds = Math.round(checks.reduce((sum, check) => sum + check.durationMs, 0) / 1000);
    const failed = checks.find((check) => check.status === 'failed');
    const summary = failed
      ? `线程已就绪，但验证没通过：${failed.summary}`
      : `线程已就绪，验证通过（${checks.length} 项检查，${seconds} 秒）`;
    addInboxItem(ctx, { id: `in-review-${thread.id}-${state.counters.review}`, kind: 'review', threadId: thread.id, summary });
  }

  function pushQueue(ctx: StubContext, thread: ThreadSummary, message: QueuedMessage): void {
    const threadId = thread.id;
    const queue = state.queued.get(threadId) ?? [];
    queue.push(message);
    state.queued.set(threadId, queue);
    thread.pendingFollowUps = queue.length;
    appendEvent(ctx, thread, { type: 'user.message', messageId: message.messageId, text: message.text, followUp: 'queue' });
    ctx.push({ type: 'thread.changed', threadId });
  }

  function beginTurn(ctx: StubContext, thread: ThreadSummary, message: QueuedMessage & { followUp: 'send' | 'queue' }): void {
    const turnId = nextTurnId(ctx.world, thread.id);
    if (message.followUp !== 'queue') appendEvent(ctx, thread, { type: 'user.message', messageId: message.messageId, text: message.text, followUp: message.followUp });
    appendEvent(ctx, thread, { type: 'message.delivery', messageId: message.messageId, state: 'sent', detail: null });
    if (isTerminal(thread)) {
      // 终端型程序自己管回合，Ruddan 判断不了它什么时候结束（能力声明里 detectsTurnEnds 为 false）。
      if (!thread.sessionAlive) {
        thread.sessionAlive = true;
        appendEvent(ctx, thread, { type: 'session.started', pid: 40_000 + world.threads.indexOf(thread) });
      }
      void runSteps(ctx, thread, turnId, terminalSteps(message.text, stepMs), false);
      return;
    }
    startTurn(ctx, thread, turnId, message.text);
  }

  function startTurn(ctx: StubContext, thread: ThreadSummary, turnId: string, prompt: string): void {
    // 新回合一开始，上一轮的验证证据就不再对应现在的工作树（FR-REV-13）。
    const previous = ctx.world.changePackages[thread.id];
    if (previous) {
      previous.evidence.status = 'expired';
      previous.evidence.expiredAt = ctx.now();
    }
    // 上一轮的改动要重新来过，那条“待审查”也就不作数了。
    const review = pendingOf(ctx.world, thread.id, 'review');
    if (review) dismissInboxItem(ctx, review.entry.id);
    if (thread.title.startsWith('新线程')) {
      thread.title = excerpt(prompt);
      ctx.push({ type: 'thread.changed', threadId: thread.id });
    }
    state.lastPrompt.set(thread.id, prompt);
    appendEvent(ctx, thread, { type: 'turn.started', turnId });
    void runSteps(ctx, thread, turnId, fullTurnSteps(thread, turnId, prompt, stepMs), true);
  }

  function drainQueue(ctx: StubContext, thread: ThreadSummary): void {
    const queue = state.queued.get(thread.id);
    const next = queue?.shift();
    thread.pendingFollowUps = queue?.length ?? 0;
    if (queue && queue.length === 0) state.queued.delete(thread.id);
    if (next) beginTurn(ctx, thread, { ...next, followUp: 'queue' });
  }

  function clearQueue(ctx: StubContext, thread: ThreadSummary): void {
    if (!state.queued.has(thread.id)) return;
    for (const message of state.queued.get(thread.id) ?? []) {
      appendEvent(ctx, thread, { type: 'message.delivery', messageId: message.messageId, state: 'failed', detail: '发送前已被取消' });
    }
    state.queued.delete(thread.id);
    thread.pendingFollowUps = 0;
    ctx.push({ type: 'thread.changed', threadId: thread.id });
  }

  /** 检查点落盘之后线程才进入就绪（FR-WS-07）。 */
  function finishTurn(ctx: StubContext, thread: ThreadSummary, turnId: string): void {
    const prompt = state.lastPrompt.get(thread.id) ?? thread.title;
    appendEvent(ctx, thread, { type: 'usage', inputTokens: 48_210, outputTokens: 3_120, contextUsedPct: 19 });
    const checkpoint = addCheckpoint(ctx, thread, turnId);
    appendEvent(ctx, thread, { type: 'checkpoint.saved', checkpointId: checkpoint.id, turnId });
    appendEvent(ctx, thread, { type: 'turn.end', turnId, reason: 'completed' });
    const pkg = buildSampleChange({ threadId: thread.id, turnId, checkpointId: checkpoint.id, now: ctx.now(), prompt });
    ctx.world.changePackages[thread.id] = pkg;
    setState(ctx, thread, 'ready', 'evidence-passed', null);
    addReviewItem(ctx, thread, pkg);
    drainQueue(ctx, thread);
  }

  function pauseForApproval(ctx: StubContext, thread: ThreadSummary, turnId: string, step: Extract<Step, { kind: 'approval' }>, rest: Step[]): void {
    state.counters.approval += 1;
    const requestId = `req-${thread.id}-${state.counters.approval}`;
    addInboxItem(ctx, {
      id: `in-${requestId}`,
      kind: 'approval',
      threadId: thread.id,
      requestId,
      summary: step.summary,
      command: step.command,
      paths: step.paths,
      options: [...APPROVAL_OPTIONS],
    });
    appendEvent(ctx, thread, {
      type: 'permission.request',
      requestId,
      summary: step.summary,
      options: [...APPROVAL_OPTIONS],
      command: step.command,
      paths: step.paths,
      sourceName: null,
    });
    setState(ctx, thread, 'waiting', 'awaiting-approval', { reason: step.summary, wakeSource: '你的批准' });
    state.open.set(thread.id, { turnId, requestId, rest });
  }

  /**
   * 回合因被拒绝而结束。之后排队的消息照常接着发；除非拒绝时还附了反馈；
   * 那段反馈要先作为下一轮发出去（FR-PRM-05），排队的消息排在它后面。
   */
  function endDenied(ctx: StubContext, thread: ThreadSummary, turnId: string, drain: boolean): void {
    appendEvent(ctx, thread, { type: 'turn.end', turnId, reason: 'denied' });
    setState(ctx, thread, 'idle', 'turn-denied', null);
    if (drain) drainQueue(ctx, thread);
  }

  /** 没有登记后续步骤的等待（种子里的那些）：停下的同时把还没答复的请求作废，待办随之消失。 */
  function cancelOpenRequests(ctx: StubContext, thread: ThreadSummary): void {
    const cancelled: string[] = [];
    for (const kind of ['approval', 'question'] as const) {
      const record = pendingOf(ctx.world, thread.id, kind);
      if (!record) continue;
      record.resolution = { by: DECIDED_BY, at: ctx.now() };
      record.resolvedAt = ctx.now();
      thread.openInboxCount = Math.max(0, thread.openInboxCount - 1);
      cancelled.push(record.entry.id);
      appendEvent(ctx, thread, {
        type: 'inbox.resolved',
        itemId: record.entry.id,
        requestId: record.entry.requestId ?? null,
        resolution: {},
        by: DECIDED_BY,
      });
      ctx.push({ type: 'thread.changed', threadId: thread.id });
    }
    inboxChanged(ctx, { removed: cancelled });
  }

  async function runSteps(ctx: StubContext, thread: ThreadSummary, turnId: string, steps: Step[], isTurn: boolean): Promise<void> {
    const active = { turnId, cancelled: false };
    state.active.set(thread.id, active);
    if (isTurn) setState(ctx, thread, 'running', 'turn-in-progress', null);
    try {
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index];
        if (!step) continue;
        await wait(step.delayMs);
        // 停止之后，或者这个线程上已经开了新的回合，旧的脚本就静默退出。
        if (active.cancelled || state.active.get(thread.id) !== active) return;
        if (step.kind === 'emit') {
          appendEvent(ctx, thread, step.payload);
        } else if (step.kind === 'terminal') {
          writeTerminal(ctx, thread, step.text);
        } else if (step.kind === 'approval') {
          if (state.sessionAllowed.has(thread.id)) continue;
          pauseForApproval(ctx, thread, turnId, step, steps.slice(index + 1));
          return;
        } else {
          finishTurn(ctx, thread, turnId);
        }
      }
    } finally {
      if (state.active.get(thread.id) === active) state.active.delete(thread.id);
      if (state.active.size === 0) {
        for (const waiter of state.idleWaiters) waiter();
        state.idleWaiters.clear();
      }
    }
  }

  function handleInboxResolved(ctx: StubContext, record: StubInboxRecord, resolution: StubResolution, messageId: string | null): void {
    const thread = ctx.world.threads.find((candidate) => candidate.id === record.entry.threadId);
    if (!thread) return;
    const granted = isGranted(record, resolution);
    const chosen = record.entry.options?.find((option) => option.id === resolution.optionId);

    if (record.entry.kind === 'approval') {
      const pending = state.open.get(thread.id);
      // 登记过的等待（脚本停在审批上）按登记的步骤接着跑；种子里的等待没有登记，走通用的收尾。
      const registered = pending !== undefined && pending.requestId === record.entry.requestId ? pending : null;
      const idleWaiting = thread.status === 'waiting' && !state.active.has(thread.id);

      if (granted) {
        if (registered) {
          state.open.delete(thread.id);
          if (chosen?.id === SESSION_ALLOW_OPTION) state.sessionAllowed.add(thread.id);
          // 回到进行中，接着跑批准之后的那几步。
          void runSteps(ctx, thread, registered.turnId, registered.rest, true);
        } else if (idleWaiting) {
          const turnId = lastTurnId(ctx.world, thread.id);
          void runSteps(ctx, thread, turnId, afterApprovalSteps(turnId, stepMs), true);
        }
        return;
      }

      // 拒绝时附带的文字是给智能体的反馈，作为新一轮发出去（FR-PRM-05）。
      const feedback = resolution.text?.trim();
      if (registered) {
        state.open.delete(thread.id);
        endDenied(ctx, thread, registered.turnId, !feedback);
      } else if (idleWaiting) {
        endDenied(ctx, thread, lastTurnId(ctx.world, thread.id), !feedback);
      }
      if (feedback) beginTurn(ctx, thread, { text: feedback, messageId: messageId ?? `feedback-${record.entry.id}`, followUp: 'send' });
      return;
    }

    if (record.entry.kind === 'question') {
      if (thread.status !== 'waiting' || state.active.has(thread.id)) return;
      const answer = resolution.text?.trim() || chosen?.label || resolution.optionId || '';
      const turnId = lastTurnId(ctx.world, thread.id);
      appendEvent(ctx, thread, { type: 'user.message', messageId: messageId ?? `answer-${record.entry.id}`, text: answer, followUp: 'response' });
      appendEvent(ctx, thread, { type: 'message.delivery', messageId: messageId ?? `answer-${record.entry.id}`, state: 'sent', detail: null });
      void runSteps(ctx, thread, turnId, afterAnswerSteps(thread, turnId, stepMs), true);
    }
  }

  if (!watched.has(world)) {
    watched.add(world);
    onInboxResolved(world, handleInboxResolved);
  }

  /** 现在发不出新的一轮：回合在跑、停在审批上，或新工作树还在准备。终端型程序没有回合，随时都能发。 */
  const busy = (thread: ThreadSummary): boolean =>
    !isTerminal(thread) && (state.active.has(thread.id) || state.open.has(thread.id) || thread.status === 'waiting');

  return {
    get(params, ctx) {
      return { thread: requireThread(ctx.world, params.threadId) };
    },

    history(params, ctx) {
      requireThread(ctx.world, params.threadId);
      const fromSeq = Math.max(1, params.fromSeq ?? 1);
      const limit = params.limit ?? 200;
      const newer = (ctx.world.events[params.threadId] ?? []).filter((event) => event.seq >= fromSeq);
      return { events: [...newer.slice(0, limit)], hasMore: newer.length > limit };
    },

    send(params, ctx) {
      if (params.followUp === 'steer') return this.steer(params, ctx);
      const thread = requireThread(ctx.world, params.threadId);
      const text = params.text.trim();
      if (!text) throw new TransportError('invalid_params', '消息不能为空');
      const messageId = params.clientMessageId ?? `gen-${++state.counters.message}`;
      // 同一条消息重复到达，不重复发送（FR-THR-14）。
      if (state.seen.has(messageId)) return accepted();
      state.seen.add(messageId);

      if (params.followUp === 'queue' && !isTerminal(thread)) {
        pushQueue(ctx, thread, { text, messageId });
        if (!busy(thread)) { drainQueue(ctx, thread); return accepted(); }
        return accepted(thread.statusReason === 'working-tree-setup' ? '新工作树还在准备，准备好后自动发送。' : '已排到这一回合结束后发送。');
      }

      const pendingApproval = pendingOf(ctx.world, thread.id, 'approval');
      if (pendingApproval) {
        // 审批未决时直接输入文字，等价于拒绝并给出反馈，反馈原样发给智能体（FR-PRM-05）。
        resolveInboxItem(ctx, pendingApproval.entry.id, { text }, messageId);
        return accepted('已拒绝刚才的请求，并把这段话作为反馈发给了智能体。');
      }
      const pendingQuestion = pendingOf(ctx.world, thread.id, 'question');
      if (pendingQuestion) {
        resolveInboxItem(ctx, pendingQuestion.entry.id, { text }, messageId);
        return accepted();
      }

      if (busy(thread)) {
        if (!thread.provider.capabilities.supportsQueue) {
          throw new TransportError('conflict', '智能体还在运行。等它结束，或者先把它停下。');
        }
        pushQueue(ctx, thread, { text, messageId });
        return accepted(thread.statusReason === 'working-tree-setup' ? '新工作树还在准备，准备好后自动发送。' : '已排到这一回合结束后发送。');
      }
      beginTurn(ctx, thread, { text, messageId, followUp: 'send' });
      return accepted();
    },

    steer(params, ctx) {
      const thread = requireThread(ctx.world, params.threadId);
      const text = params.text.trim();
      if (!text) throw new TransportError('invalid_params', '消息不能为空');
      if (!thread.provider.capabilities.supportsSteer) {
        throw new TransportError('unsupported', '这个提供方不支持引导当前回合。可以等回合结束后再发，或者排队到下一回合。');
      }
      if (!state.active.has(thread.id)) throw new TransportError('conflict', '现在没有进行中的回合。');
      const messageId = params.clientMessageId ?? `gen-${++state.counters.message}`;
      if (state.seen.has(messageId)) return accepted();
      state.seen.add(messageId);
      appendEvent(ctx, thread, { type: 'user.message', messageId, text, followUp: 'steer' });
      appendEvent(ctx, thread, { type: 'message.delivery', messageId, state: 'sent', detail: null });
      appendEvent(ctx, thread, { type: 'text.delta', text: '好，按你补充的这一点继续。' });
      return accepted();
    },

    respond(params, ctx) {
      const thread = requireThread(ctx.world, params.threadId);
      const record = ctx.world.inbox.find(
        (candidate) => candidate.entry.threadId === thread.id && candidate.entry.requestId === params.requestId && candidate.resolvedAt === null,
      );
      if (!record) throw new TransportError('not_found', `这条请求已经不在了：${params.requestId}`);
      resolveInboxItem(ctx, record.entry.id, params.response);
      return accepted();
    },

    stop(params, ctx) {
      const thread = requireThread(ctx.world, params.threadId);
      if (isTerminal(thread)) {
        // 终端型程序：停下的办法是把中断信号送进它的终端。
        if (thread.sessionAlive) writeTerminal(ctx, thread, '\x03');
        return accepted();
      }
      // 停止是人的明确意图：排队的后续消息一并取消，不会之后突然发出去。
      clearQueue(ctx, thread);
      const active = state.active.get(thread.id);
      if (!active) {
        if (thread.status === 'waiting' && thread.statusReason !== 'working-tree-setup') {
          state.open.delete(thread.id);
          cancelOpenRequests(ctx, thread);
          appendEvent(ctx, thread, { type: 'turn.end', turnId: lastTurnId(ctx.world, thread.id), reason: 'stopped' });
          setState(ctx, thread, 'idle', 'stopped-by-user', null);
        }
        return accepted();
      }
      // 立刻停下：先记下结束，脚本醒来后发现已被取消就静默退出。
      active.cancelled = true;
      state.active.delete(thread.id);
      state.open.delete(thread.id);
      appendEvent(ctx, thread, { type: 'turn.end', turnId: active.turnId, reason: 'stopped' });
      setState(ctx, thread, 'idle', 'stopped-by-user', null);
      return accepted();
    },

    retry(params, ctx) {
      const thread = requireThread(ctx.world, params.threadId);
      if (state.active.has(thread.id)) throw new TransportError('conflict', '智能体还在运行。');
      const last = lastTurnEnd(ctx.world, thread.id);
      if (!last || last.reason === 'completed') {
        throw new TransportError('conflict', '这个线程没有需要重跑的回合。');
      }
      state.open.delete(thread.id);
      beginTurn(ctx, thread, {
        text: state.lastPrompt.get(thread.id) ?? thread.title,
        messageId: `retry-${ctx.now()}`,
        followUp: 'send',
      });
      return accepted();
    },

    setMode(params, ctx) {
      const thread = requireThread(ctx.world, params.threadId);
      // 界面只展示支持的档位，服务端这里再拦一次（FR-PRM-01、06）。
      if (!thread.provider.capabilities.permissionModes.includes(params.mode)) {
        throw new TransportError('invalid_params', '这个提供方不支持这档运行模式。');
      }
      thread.mode = params.mode;
      // 运行中切换即时生效（FR-PRM-08）：之后脚本走到要审批的地方按新模式来。
      appendEvent(ctx, thread, { type: 'thread.mode', mode: params.mode, by: DECIDED_BY });
      ctx.push({ type: 'thread.changed', threadId: thread.id });
      return { ...accepted(), mode: params.mode };
    },

    archive(params, ctx) {
      const thread = requireThread(ctx.world, params.threadId);
      const archived = params.archived ?? true;
      thread.isArchived = archived;
      thread.sessionAlive = thread.sessionAlive && !archived;
      appendEvent(ctx, thread, { type: archived ? 'thread.archived' : 'thread.unarchived' });
      ctx.push({ type: 'thread.changed', threadId: thread.id });
      return accepted();
    },

    pin(params, ctx) {
      const thread = requireThread(ctx.world, params.threadId);
      thread.isPinned = params.pinned;
      appendEvent(ctx, thread, { type: 'thread.pinned', pinned: params.pinned });
      ctx.push({ type: 'thread.changed', threadId: thread.id });
      return accepted();
    },

    cancelFollowUps(params, ctx) {
      const thread = requireThread(ctx.world, params.threadId);
      clearQueue(ctx, thread);
      return accepted();
    },

    revert(params, ctx) {
      const thread = requireThread(ctx.world, params.threadId);
      // 提供方回滚不了自己的对话时，在动文件之前就拒绝（FR-WS-06）。
      if (!thread.provider.capabilities.supportsRollback) {
        throw new TransportError('unsupported', '这个提供方无法回滚它的对话。为了不让对话与文件对不上，没有改动任何文件。');
      }
      const checkpoint = (ctx.world.checkpoints[thread.id] ?? []).find((candidate) => candidate.id === params.checkpointId);
      if (!checkpoint) throw new TransportError('not_found', `检查点不存在：${params.checkpointId}`);
      if (state.active.has(thread.id)) throw new TransportError('conflict', '智能体还在运行，先把它停下再回滚。');

      const pkg = ctx.world.changePackages[thread.id];
      if (pkg) {
        pkg.evidence.status = 'expired';
        pkg.evidence.expiredAt = ctx.now();
      }
      // 改动都撤回去了，那条“待审查”也就不作数了。
      const review = pendingOf(ctx.world, thread.id, 'review');
      if (review) dismissInboxItem(ctx, review.entry.id);
      if (thread.status === 'ready' || thread.status === 'readyUnverified') {
        setState(ctx, thread, 'idle', 'rolled-back', null);
      } else {
        thread.updatedAt = ctx.now();
        ctx.push({ type: 'thread.changed', threadId: thread.id });
      }
      return accepted();
    },

    completeSetup(ctx, thread) {
      if (thread.statusReason !== 'working-tree-setup') return;
      setState(ctx, thread, 'idle', null, null);
      drainQueue(ctx, thread);
    },

    whenIdle() {
      return new Promise<void>((resolve) => {
        if (state.active.size === 0) {
          resolve();
          return;
        }
        state.idleWaiters.add(resolve);
      });
    },
  };
}
