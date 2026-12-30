/**
 * 把线程的事件流整理成活动区里的块：用户消息、智能体的文字、工具调用、审批与提问、提示行。
 * 连续的文字增量并成一段；工具结果并到对应的调用上。纯逻辑。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { InboxResolution, PermissionOption, ThreadEvent, ThreadEventPayload, ThreadStatus } from '../../../lib/transport.ts';

export type ToolResult = Extract<ThreadEventPayload, { type: 'tool.result' }>;
export type PermissionCall = Extract<ThreadEventPayload, { type: 'permission.request' }>;
export type Question = Extract<ThreadEventPayload, { type: 'question' }>;
export type TurnEnd = Extract<ThreadEventPayload, { type: 'turn.end' }>;
export type Usage = Extract<ThreadEventPayload, { type: 'usage' }>;

type Delivery = Extract<ThreadEventPayload, { type: 'message.delivery' }>;
type UserBlock = Pick<Extract<ThreadEventPayload, { type: 'user.message' }>, 'text' | 'model' | 'effort' | 'workMode' | 'approvedPlan' | 'attachments' | 'mentions'>
  & { kind: 'user'; at: number; seq: number; entry: 'send' | 'steer' | 'queue'; delivery?: Delivery };

export type Block =
  | UserBlock
  | { kind: 'assistant'; at: number; seq: number; text: string }
  | { kind: 'background'; at: number; seq: number; name: string | null; nativeAgent?: true; endedAt?: number;
      progress?: Extract<ThreadEventPayload, { type: 'notice' }>['taskProgress'];
      delegation?: Extract<ThreadEventPayload, { type: 'background.started' }>['delegation'];
      outcome: Extract<ThreadEventPayload, { type: 'background.ended' }>['outcome'] | 'running' }
  | { kind: 'tool'; at: number; seq: number; callId: string; name: string; summary: string; input: string | null;
      result: ToolResult | null; unconfirmed?: true }
  | { kind: 'permission'; at: number; seq: number; request: PermissionCall }
  | { kind: 'question'; at: number; seq: number; question: Question }
  | {
      kind: 'notice';
      at: number;
      seq: number;
      notice: 'checkpoint' | 'restored' | 'provider' | 'info' | 'turn-end' | 'error' | 'rate-limited';
      change?: Extract<ThreadEventPayload, { type: 'thread.providerChanged' }>;
      completedTask?: Extract<ThreadEventPayload, { type: 'notice' }>['completedTask'];
      restored?: { checkpointId: string; backupId: string };
      reason?: TurnEnd['reason'];
      message?: string;
      usage?: Usage;
      resetAt?: number;
      status?: ThreadStatus;
    };

type Tool = Extract<Block, { kind: 'tool' }>;
export type ToolGroup = { kind: 'tools'; seq: number; calls: Tool[] };

/** 只折叠相邻且已确认成功的调用。保留每次的输入、结果和原始顺序。 */
export function groupTools(blocks: readonly Block[]): (Block | ToolGroup)[] {
  const rows: (Block | ToolGroup)[] = [];
  for (const block of blocks) {
    const last = rows.at(-1);
    if (block.kind === 'tool' && !block.unconfirmed && block.result?.ok) {
      if (last?.kind === 'tools') { last.calls.push(block); continue; }
      if (last?.kind === 'tool' && !last.unconfirmed && last.result?.ok) {
        rows[rows.length - 1] = { kind: 'tools', seq: last.seq, calls: [last, block] };
        continue;
      }
    }
    rows.push(block);
  }
  return rows;
}

export function buildBlocks(events: readonly ThreadEvent[]): Block[] {
  const blocks: Block[] = [];
  const messages = new Map<string, UserBlock>();
  const pending = new Map<string, Extract<Block, { kind: 'tool' }>>();
  const tasks = new Map<number, Extract<Block, { kind: 'background' }>>();
  // ended 先于最终通知到达。历史里只按一对确切编号归并，不能按任务标题或提示文本判断。
  const attempts = new Map<string, Extract<Block, { kind: 'background' }>>();
  const answered = new Set<number>();
  let pendingUsage: Usage | undefined;

  for (const event of events) {
    const payload = event.payload;
    if (tasks.size && (payload.type === 'thread.archived' || payload.type === 'session.exited' ||
      payload.type === 'session.started' || payload.type === 'thread.providerChanged' ||
      (payload.type === 'thread.state' && payload.reason === 'recovered'))) {
      for (const task of tasks.values()) task.outcome = 'unconfirmed';
      tasks.clear();
    }
    // 旧主机未记录 tool.closed。工具编号只在本轮有效，迟到的结果不可跨回合补到旧卡片。
    if (pending.size && (payload.type === 'turn.end' || payload.type === 'turn.started' ||
        payload.type === 'session.started' || payload.type === 'session.exited' || payload.type === 'thread.archived' ||
        payload.type === 'checkpoint.reverted' || payload.type === 'thread.providerChanged' ||
        (payload.type === 'thread.state' && payload.status !== 'running' && payload.status !== 'waiting'))) {
      for (const tool of pending.values()) tool.unconfirmed = true;
      pending.clear();
    }
    switch (payload.type) {
      case 'user.message': {
        const message: UserBlock = {
          kind: 'user', at: event.at, seq: event.seq, text: payload.text,
          ...(payload.workMode ? { workMode: payload.workMode } : {}),
          ...(payload.approvedPlan ? { approvedPlan: payload.approvedPlan } : {}),
          model: payload.model, effort: payload.effort, attachments: payload.attachments, mentions: payload.mentions,
          entry: payload.followUp === 'response' ? 'send' : payload.followUp,
        };
        blocks.push(message);
        messages.set(payload.messageId, message);
        break;
      }
      case 'message.delivery': {
        const message = messages.get(payload.messageId);
        if (message) message.delivery = payload;
        else if (payload.state !== 'sent' && payload.detail) {
          blocks.push({ kind: 'notice', at: event.at, seq: event.seq, notice: 'error', message: payload.detail });
        }
        break;
      }
      case 'text.delta': {
        const last = blocks.at(-1);
        if (last && last.kind === 'assistant') last.text += payload.text;
        else blocks.push({ kind: 'assistant', at: event.at, seq: event.seq, text: payload.text });
        break;
      }
      case 'background.started': {
        const block: Extract<Block, { kind: 'background' }> = {
          kind: 'background', seq: event.seq, at: event.at, name: payload.name, outcome: 'running',
          ...(payload.delegation && { delegation: payload.delegation }),
          ...(payload.nativeAgent && !payload.delegation && { nativeAgent: true as const }),
        };
        tasks.set(event.seq, block);
        if (payload.delegation) attempts.set(payload.delegation.attemptId, block);
        blocks.push(block);
        break;
      }
      case 'background.ended': {
        const task = tasks.get(payload.startedSeq);
        if (task) {
          task.outcome = payload.outcome;
          if (task.nativeAgent) task.endedAt = event.at;
        } else if (payload.nativeAgent) {
          // 只载入最近一页时先展示只读记录，载入早先事件后沿用同一个键。
          blocks.push({ kind: 'background', seq: payload.startedSeq, at: payload.nativeAgent.startedAt,
            name: payload.nativeAgent.name, nativeAgent: true, endedAt: event.at, outcome: payload.outcome });
        } else blocks.push({ kind: 'background', seq: event.seq, at: event.at, name: null, outcome: payload.outcome });
        tasks.delete(payload.startedSeq);
        break;
      }
      case 'tool.call': {
        const old = pending.get(payload.callId);
        if (old) old.unconfirmed = true;
        const block: Extract<Block, { kind: 'tool' }> = {
          kind: 'tool',
          at: event.at,
          seq: event.seq,
          callId: payload.callId,
          name: payload.name,
          summary: payload.summary,
          input: payload.input,
          result: null,
        };
        pending.set(payload.callId, block);
        blocks.push(block);
        break;
      }
      case 'tool.closed':
      case 'tool.result': {
        const block = pending.get(payload.callId);
        if (!block) break;
        if (payload.type === 'tool.closed') block.unconfirmed = true;
        else block.result = payload;
        pending.delete(payload.callId);
        break;
      }
      case 'permission.request':
        blocks.push({ kind: 'permission', at: event.at, seq: event.seq, request: payload });
        break;
      case 'question':
        blocks.push({ kind: 'question', at: event.at, seq: event.seq, question: payload });
        break;
      case 'checkpoint.saved':
        blocks.push({ kind: 'notice', at: event.at, seq: event.seq, notice: 'checkpoint' });
        break;
      case 'thread.providerChanged':
        blocks.push({ kind: 'notice', at: event.at, seq: event.seq, notice: 'provider', change: payload });
        pendingUsage = undefined;
        break;
      case 'checkpoint.reverted':
        blocks.push({ kind: 'notice', at: event.at, seq: event.seq, notice: 'restored',
          restored: { checkpointId: payload.checkpointId, backupId: payload.backupId } });
        pendingUsage = undefined;
        break;
      case 'notice': {
        const ref = payload.completedTask ?? payload.taskProgress;
        const entry = ref && attempts.get(ref.attemptId);
        if (entry && entry.delegation?.taskId === ref.taskId) {
          if (payload.completedTask) {
            if (entry.outcome === 'ended') answered.add(entry.seq);
          } else if (payload.taskProgress) {
            entry.progress = payload.taskProgress;
            break;
          }
        }
        blocks.push({ kind: 'notice', at: event.at, seq: event.seq, notice: 'info', message: payload.message,
          ...(payload.completedTask && { completedTask: payload.completedTask }) });
        break;
      }
      case 'usage':
        pendingUsage = payload;
        break;
      case 'turn.end':
        blocks.push({ kind: 'notice', at: event.at, seq: event.seq, notice: 'turn-end', reason: payload.reason, usage: pendingUsage });
        pendingUsage = undefined;
        break;
      case 'error':
        blocks.push({ kind: 'notice', at: event.at, seq: event.seq, notice: 'error', message: payload.message });
        break;
      case 'rate.limited':
        blocks.push({ kind: 'notice', at: event.at, seq: event.seq, notice: 'rate-limited', resetAt: payload.resetAt ?? undefined });
        break;
      default:
        // turn.started 与 thread.state 不在活动区里显示：回合开始看用户消息，状态看页头。
        break;
    }
  }
  return answered.size ? blocks.filter(block => block.kind !== 'background' || !answered.has(block.seq)) : blocks;
}

export type RequestOutcomeState = 'granted' | 'denied' | 'answered' | 'cancelled';

/** 这次处理对一条请求意味着什么。只给了文字的审批算拒绝（FR-PRM-05）。 */
export function requestOutcome(
  kind: 'approval' | 'question',
  options: readonly PermissionOption[] | null,
  resolution: InboxResolution,
): RequestOutcomeState {
  if (resolution.decidedBy === 'provider' || resolution.decidedBy === 'system') return 'cancelled';
  if (kind === 'question') return 'answered';
  if (resolution.optionId === undefined) return 'denied';
  const behavior = options?.find((option) => option.id === resolution.optionId)?.behavior;
  return behavior === 'deny' ? 'denied' : behavior ? 'granted' : 'answered';
}

/** 只显示当前线程最新一次上报的上下文占用。不同模型的窗口大小不能从 token 总数反推。 */
export function latestContextUsed(events: readonly ThreadEvent[], threadId: string): number | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.threadId !== threadId) continue;
    if (event.payload.type === 'thread.providerChanged' || event.payload.type === 'checkpoint.reverted') return null;
    if (event.payload.type !== 'usage') continue;
    const pct = event.payload.contextUsedPct;
    return pct !== null && Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : null;
  }
  return null;
}

/** 只采信同一身份最后一个完整回合里一致的 Claude 版本。别名仍随主机设置解析。 */
export function reportedClaudeModel(events: readonly ThreadEvent[], threadId: string) {
  let done = false;
  let model: string | undefined;
  for (let i = events.length - 1; i >= 0; --i) {
    const item = events[i]!;
    if (item.threadId !== threadId) continue;
    const event = item.payload;
    if (event.type === 'thread.providerChanged' || event.type === 'checkpoint.reverted') break;
    if (event.type === 'turn.end') {
      if (done || event.reason !== 'completed') break;
      done = true;
    }
    if (!done) continue;
    if (event.type === 'turn.started') return model;
    if (event.type !== 'usage') continue;
    if (!event.model || !/^claude-(?:sonnet|opus|haiku|fable)-\d[\w.-]{0,96}$/.test(event.model) ||
      model && model !== event.model) return;
    model = event.model;
  }
}
