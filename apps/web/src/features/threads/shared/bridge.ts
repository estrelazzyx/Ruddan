/**
 * 各个打桩共用的小工具，以及线程打桩与收件箱打桩之间的接缝：待办被处理后通知线程。
 * 纯逻辑。真实系统里这一段由服务端的编排器完成，这里只是让内存打桩的行为对得上契约与需求。
 *
 * 相对路径 import 一律带扩展名。
 */
import {
  TransportError,
  type Accepted,
  type InboxAction,
  type InboxEntry,
  type InboxKind,
  type InboxResponse,
  type StubContext,
  type StubInboxRecord,
  type StubResolution,
  type StubWorld,
  type ThreadEvent,
  type ThreadEventPayload,
  type ThreadSummary,
} from '../../../lib/transport.ts';

/** 这台设备在留痕里的名字。真实服务端写的是设备或会话的标识。 */
export const DECIDED_BY = '你（这台设备）';

let commandCounter = 0;

/** 写方法成功时的统一返回：契约规定 accepted 恒为 true，被拒绝一律是带错误码的错误。 */
export function accepted(warning: string | null = null): Accepted {
  commandCounter += 1;
  return { accepted: true, commandId: `cmd-${commandCounter}`, warning };
}

export function requireThread(world: StubWorld, threadId: string): ThreadSummary {
  const thread = world.threads.find((candidate) => candidate.id === threadId);
  if (!thread) throw new TransportError('not_found', `线程不存在：${threadId}`);
  return thread;
}

export function findInboxRecord(world: StubWorld, itemId: string): StubInboxRecord | null {
  return world.inbox.find((record) => record.entry.id === itemId) ?? null;
}

export function requireInboxRecord(world: StubWorld, itemId: string): StubInboxRecord {
  const record = findInboxRecord(world, itemId);
  if (!record) throw new TransportError('not_found', `待办不存在：${itemId}`);
  return record;
}

/** 收件箱里这个线程还没处理的那类待办。 */
export function pendingOf(world: StubWorld, threadId: string, kind: InboxKind): StubInboxRecord | null {
  return world.inbox.find((record) => record.entry.threadId === threadId && record.entry.kind === kind && record.resolvedAt === null) ?? null;
}

/** 改线程状态。state / stateReason 是契约里保留的旧名，值必须跟着新名一起变。 */
export function setThreadStatus(
  thread: ThreadSummary,
  status: ThreadSummary['status'],
  reason: string | null,
  waitingFor: ThreadSummary['waitingFor'],
  at: number,
): void {
  thread.status = status;
  thread.statusReason = reason;
  thread.state = status;
  thread.stateReason = reason;
  thread.waitingFor = waitingFor;
  thread.updatedAt = at;
  thread.sessionAlive = !thread.isArchived && status !== 'failed';
}

/** 往事件流末尾追加一条：编上序号、更新线程摘要、推给订阅方。 */
export function appendEvent(ctx: StubContext, thread: ThreadSummary, payload: ThreadEventPayload): ThreadEvent {
  const list = ctx.world.events[thread.id] ?? (ctx.world.events[thread.id] = []);
  const event: ThreadEvent = {
    threadId: thread.id,
    seq: (list.at(-1)?.seq ?? 0) + 1,
    at: ctx.now(),
    payload,
  };
  list.push(event);
  thread.lastSeq = event.seq;
  thread.updatedAt = event.at;
  ctx.push({ type: 'thread.event', ...event });
  return event;
}

/** 收件箱有变化：修订号加一，通知所有设备哪些待办新增、消失或变了（FR-INB-06、FR-RMT-20）。 */
export function inboxChanged(
  ctx: StubContext,
  change: { added?: string[]; removed?: string[]; changed?: string[] } = {},
): void {
  ctx.world.inboxRevision += 1;
  ctx.push({
    type: 'inbox.changed',
    revision: ctx.world.inboxRevision,
    added: change.added ?? [],
    removed: change.removed ?? [],
    changed: change.changed ?? [],
    at: ctx.now(),
  });
}

/** 这类待办在首屏上能直接做什么：要答复的答复，就绪的去看改动，失败的可以重试，其余点进去看。 */
export function actionFor(kind: InboxKind): InboxAction {
  if (kind === 'approval' || kind === 'question') return 'respond';
  if (kind === 'review') return 'review';
  if (kind === 'failed') return 'retry';
  return 'open';
}

/** 新建一条待办。threadTitle、projectRoot 这类随线程而定的字段由这里补齐。 */
export function addInboxItem(
  ctx: StubContext,
  input: {
    id: string;
    kind: InboxKind;
    threadId: string;
    requestId?: string | null;
    summary: string;
    command?: string[] | null;
    paths?: string[] | null;
    options?: InboxEntry['options'];
    agentName?: string | null;
  },
): StubInboxRecord {
  const thread = requireThread(ctx.world, input.threadId);
  const project = ctx.world.projects.find((candidate) => candidate.id === thread.projectId) ?? null;
  const record: StubInboxRecord = {
    entry: {
      id: input.id,
      kind: input.kind,
      threadId: thread.id,
      requestId: input.requestId ?? null,
      threadTitle: thread.title,
      projectRoot: project?.root ?? null,
      environmentId: thread.environmentId,
      summary: input.summary,
      waitedMs: 0,
      createdAt: ctx.now(),
      action: actionFor(input.kind),
      command: input.command ?? null,
      paths: input.paths ?? null,
      options: input.options ?? null,
      recommendedOptionId: input.options?.find((option) => option.recommended)?.id ?? null,
      agentName: input.agentName ?? null,
      snoozedUntil: null,
    },
    snoozedUntil: null,
    resolvedAt: null,
    resolution: null,
  };
  ctx.world.inbox.push(record);
  thread.openInboxCount += 1;
  inboxChanged(ctx, { added: [record.entry.id] });
  ctx.push({ type: 'thread.changed', threadId: thread.id });
  return record;
}

/** 答复里给了什么：选了哪个选项，或者直接打了什么字。 */
export function answerOf(response: InboxResponse | undefined): { optionId?: string; text?: string } | null {
  if (!response) return null;
  return 'optionId' in response ? { optionId: response.optionId } : { text: response.text };
}

/** 这次答复算不算批准。只给文字不算（FR-PRM-05：输入文字等价于拒绝并给出反馈）。 */
export function isGranted(record: StubInboxRecord, resolution: StubResolution): boolean {
  if (resolution.optionId === undefined) return false;
  return (record.entry.options?.find((option) => option.id === resolution.optionId)?.behavior ?? 'allow') !== 'deny';
}

export type InboxListener = (
  ctx: StubContext,
  record: StubInboxRecord,
  resolution: StubResolution,
  messageId: string | null,
) => void;

const listeners = new WeakMap<StubWorld, Set<InboxListener>>();

/** 订阅“待办被处理”。返回取消订阅的函数。 */
export function onInboxResolved(world: StubWorld, listener: InboxListener): () => void {
  let set = listeners.get(world);
  if (!set) {
    set = new Set();
    listeners.set(world, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

/**
 * 处理一条待办：校验答复、写留痕、更新线程的待办计数、在线程里留一条处理记录、推送事件、通知线程。
 * 重复处理会被拒绝（FR-INB-05：同一事项不得重复出现）。
 *
 * messageId：这段文字同时是一条用户消息时（在审批卡上直接打字）它的幂等标识，线程据此不重复发送。
 */
export function resolveInboxItem(
  ctx: StubContext,
  itemId: string,
  response: InboxResponse | undefined,
  messageId: string | null = null,
): StubInboxRecord {
  const record = requireInboxRecord(ctx.world, itemId);
  if (record.resolvedAt !== null) throw new TransportError('conflict', '这条待办已经处理过了');

  const needsAnswer = record.entry.kind === 'approval' || record.entry.kind === 'question';
  const answer = answerOf(response);
  if (needsAnswer && !answer) throw new TransportError('invalid_params', '这类待办需要先给出答复');
  if (answer?.optionId !== undefined) {
    // 选项 ID 必须是提供方给过的，不替用户猜（FR-PRM-03）。
    if (!record.entry.options?.some((option) => option.id === answer.optionId)) {
      throw new TransportError('invalid_params', `未知的选项：${answer.optionId}`);
    }
  }
  if (answer?.text !== undefined && !answer.text.trim()) throw new TransportError('invalid_params', '答复不能是空文本');

  // 留痕：谁、在什么时候、答复了什么（FR-SEC-15）。
  const resolution: StubResolution = { ...answer, by: DECIDED_BY, at: ctx.now() };
  record.resolution = resolution;
  record.resolvedAt = resolution.at;
  record.snoozedUntil = null;

  const thread = requireThread(ctx.world, record.entry.threadId);
  thread.openInboxCount = Math.max(0, thread.openInboxCount - 1);

  // 请求类待办的处理结果同时记在线程的事件流里，线程内的卡片据此显示“已批准”“已拒绝”（FR-SEC-15）。
  if (needsAnswer) {
    appendEvent(ctx, thread, {
      type: 'inbox.resolved',
      itemId: record.entry.id,
      requestId: record.entry.requestId ?? null,
      resolution: answer ?? {},
      by: resolution.by,
    });
  }
  inboxChanged(ctx, { removed: [record.entry.id] });
  ctx.push({ type: 'thread.changed', threadId: thread.id });
  for (const listener of listeners.get(ctx.world) ?? []) listener(ctx, record, resolution, messageId);
  return record;
}

/** 略过一条状态类待办（待审查、失败、等待超时）。审批与提问必须答复，不能略过。 */
export function dismissInboxItem(ctx: StubContext, itemId: string): StubInboxRecord {
  const record = requireInboxRecord(ctx.world, itemId);
  if (record.entry.kind === 'approval' || record.entry.kind === 'question') {
    throw new TransportError('invalid_params', '审批与提问必须答复，不能略过');
  }
  if (record.resolvedAt !== null) throw new TransportError('conflict', '这条待办已经处理过了');
  record.resolution = { by: DECIDED_BY, at: ctx.now() };
  record.resolvedAt = record.resolution.at;
  record.snoozedUntil = null;
  const thread = requireThread(ctx.world, record.entry.threadId);
  thread.openInboxCount = Math.max(0, thread.openInboxCount - 1);
  inboxChanged(ctx, { removed: [record.entry.id] });
  ctx.push({ type: 'thread.changed', threadId: thread.id });
  return record;
}
