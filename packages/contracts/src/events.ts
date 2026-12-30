/**
 * 事件（DP-6、FR-RMT-20、§7.5）。
 *
 * 两类通道，别混：
 * - **线程事件流**：每个线程一条，序号单调递增，落库，可以按游标重放。这里只放轻量的状态变更与文本。
 * - **连接级通知**：不落库，发给当前连着的设备，用来提示“有东西变了”。
 *
 * 原始命令输出走第三条通道（见 protocol.ts 的 OutputChunk），**绝不放进事件流**：
 * 一条繁忙命令的输出会冲垮事件存储、卡住所有线程（§7.5）。
 */
import type { DelegationState } from './delegation.ts';
import type { InboxChange } from './inbox.ts';
import type { PermissionMode, ThreadStatus } from './thread.ts';
import type { PermissionOption } from './inbox.ts';

/** 线程事件流的载荷。序列化时 type 必须是第一个键：有模块按 JSON 文本前缀查找事件。 */
export interface UsageWindow { usedPercent: number; resetsAt: number | null; windowDurationMins?: number }

export type ThreadEventPayload =
  | { type: 'thread.created'; title: string }
  | { type: 'thread.state'; status: ThreadStatus; reason: string | null;
      /** 结束手动等待后恢复的是同一轮审查，不再产生就绪通知。 */
      restoredFromWait?: 'cancelled' | 'timer' | 'thread-completed' | 'thread-gone' }
  | { type: 'thread.archived' }
  | { type: 'thread.waitChanged' }
  | { type: 'thread.worktreeRemoved' }
  | { type: 'thread.unarchived' }
  | { type: 'thread.pinned'; pinned: boolean }
  | { type: 'thread.mode'; mode: PermissionMode; by: string | null }
  | { type: 'thread.providerChanged'; from: string; to: string; model: string | null;
      history: 'native' | 'transfer' | 'none'; contextChars: number }
  /** 用户的一条消息被受理时落库。每台设备靠它还原对话，顺序与助手的文本交错。 */
  | {
      type: 'user.message';
      transferred?: true;
      workMode?: import('./thread.ts').WorkMode;
      approvedPlan?: string;
      usesGoal?: true;
      model?: string;
      effort?: string;
      attachments?: { name: string; bytes: number; truncated: boolean; delivery: 'inline' | 'image' }[];
      mentions?: { threadId: string; title: string; omitted: number }[];
      messageId: string;
      text: string;
      /** send 正常发送；steer 引导当前回合；queue 排到下一回合；response 作为对一条请求的答复。 */
      followUp: 'send' | 'steer' | 'queue' | 'response';
    }
  /** 一条消息的送达状态（6.3.3）。无法确认是否送达时标为 unconfirmed，不冒重复发送的风险。 */
  | { type: 'message.delivery'; messageId: string; state: 'sent' | 'unconfirmed' | 'failed'; detail: string | null }
  | { type: 'turn.started'; turnId: string }
  | { type: 'text.delta'; text: string; plan?: true }
  | { type: 'tool.call'; callId: string; name: string; summary: string; input: string | null }
  /** 结束跟踪但没有得到工具的执行结果。不得将此事件计为成功或失败。 */
  | { type: 'tool.closed'; callId: string; reason: 'completed' | 'interrupted' | 'error' | 'session-exited' | 'archived' | 'recovered' | 'replaced' }
  | { type: 'background.started'; name: string | null; nativeAgent?: true; delegation?: { taskId: string; attemptId: string } }
  | { type: 'background.ended'; startedSeq: number;
      /** 独立分页时仍能说明原生子智能体的身份。只取已公开的名称和开始时间。 */
      nativeAgent?: { name: string | null; startedAt: number }; outcome: 'ended' | 'interrupted' | 'failed' | 'unconfirmed' }
  | {
      type: 'tool.result';
      callId: string;
      ok: boolean;
      summary: string;
      outputPreview: string | null;
      durationMs: number | null;
    }
  | {
      type: 'permission.request';
      requestId: string;
      summary: string;
      options: PermissionOption[];
      /** 要执行的确切命令与要写入的文件。驱动给不出时为 null，界面不得凭空补上。 */
      command: string[] | null;
      paths: string[] | null;
      /** 发起请求的子智能体的名字（FR-PRM-04）。 */
      sourceName: string | null;
    }
  | {
      type: 'question';
      requestId: string;
      summary: string;
      options: PermissionOption[] | null;
      sourceName: string | null;
    }
  /**
   * 一条请求类待办被处理。它同时是审批留痕（FR-SEC-15）：线程内可查谁在何时答复了什么。
   * by：null 是本机上的人；`auto:<模式>` 是按线程当时的模式自动放行；`system` 是会话结束、归档这类收尾；
   * `provider` 是提供方自己撤回了请求。resolution 只有 text 时，text 是一句说明而不是给人的回答。
   */
  | {
      type: 'inbox.resolved';
      itemId: string;
      requestId: string | null;
      resolution: { optionId?: string; text?: string };
      by: string | null;
    }
  /** 提供方的一句提示，不是错误，例如“没能续接上，改为新会话”。 */
  | { type: 'notice'; message: string; source?:
      | { origin: 'im' | 'webhook'; triggerId: string; external: true }
      | { origin: 'schedule'; triggerId: string; external: false };
      /** 同一子任务一次尝试的更新归到一条进度，缺少起始事件时仍保留 message。 */
      taskProgress?: { taskId: string; taskNumber?: number; attemptId: string; state: DelegationState; attempt: number;
        waitingForCheckpoint?: true; waitingForInstall?: true };
      completedTask?: { taskId: string; attemptId: string } }
  | { type: 'usage.limits'; primary: UsageWindow | null; secondary: UsageWindow | null }
  | { type: 'usage'; model?: string | null; cachedTokens?: number; cacheWriteTokens?: number; cacheWrite1hTokens?: number; inputTokens: number; outputTokens: number; contextUsedPct: number | null }
  | { type: 'rate.limited'; resetAt: number | null }
  | { type: 'checkpoint.saved'; checkpointId: string; turnId: string | null }
  | { type: 'checkpoint.reverted'; checkpointId: string; backupId: string; turnId: string | null }
  | { type: 'turn.end'; turnId: string; plan?: true; reason: 'completed' | 'stopped' | 'error' | 'denied' }
  | { type: 'session.started'; pid: number | null }
  | { type: 'session.exited'; exitCode: number; signal: number | null }
  /** 回复审批或提问时，决定已记录但智能体是否收到仍需核实。 */
  | { type: 'error'; message: string; responseUnconfirmed?: true };

/** 线程事件流里的一条。 */
export interface ThreadEvent {
  threadId: string;
  /** 线程内单调递增，从 1 开始。 */
  seq: number;
  at: number;
  payload: ThreadEventPayload;
}

/** 旧名，保留给内核已有的代码。 */
export type EventEnvelope = ThreadEvent;
/** 旧名，保留给内核已有的代码。 */
export type EventPayload = ThreadEventPayload;

/**
 * 服务端主动推送给一条连接的通知。发上线时包成 `{ method: 'event', params }`。
 * thread.event 是线程事件流的一员；其余是连接级的，不落库，只提示“有东西变了”。
 */
export type ServerNotification =
  | ({ type: 'thread.event' } & ThreadEvent)
  | ({ type: 'inbox.changed' } & InboxChange)
  /** 线程的摘要有变化（状态、待办数、归档等）。客户端收到后重新拉 thread.list 或该线程的摘要。 */
  | { type: 'thread.changed'; threadId: string }
  | { type: 'thread.boardChanged' }
  /** 仅发往本机，提醒正在查看的机器人面板更新。 */
  | { type: 'im.changed' }
  | { type: 'trigger.changed' }
  /** 连接的健康状况。客户端自己判断的连接状态不上这条；服务端只在主动断开或降级时发。 */
  | { type: 'connection.health'; state: 'online' | 'offline' | 'reconnecting'; detail: string | null };
