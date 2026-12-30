/**
 * 提供方发来的事实：翻译成线程事件、投影变更与待执行的副作用（DP-6、FR-PRV-04）。
 * 每个事实都来自协议的真实信号。这里同样全部在调用方的事务里完成。
 */
import type { PermissionMode, ThreadEventPayload } from '@marina/contracts';
import type { ProviderEvent } from '@marina/provider-core';
import { UNKNOWN_CAPABILITIES, type InboxItem, type Tx } from '../store.ts';
import { markPlanExit, writingPlan } from './work-mode.ts';
import { alreadyFinished, pendingCheckpoint, saveTurnCheckpoint } from './turn-checkpoint.ts';
import { awaitingProvider as scheduled } from '@marina/contracts';
import { leaveLettersInMailbox } from '../delivery.ts';
import { deliverFollowUps } from './commands.ts';
import { rememberPosition } from './positions.ts';
import { closeTool, closeTools, startTool } from './tool-lifecycle.ts';
import { beginBackground, closeBackground, endBackground, restartWhenFree } from './background.ts';
import { closeOpenRequests, type Core, type Sink } from './core.ts';

export function applyProviderEvent(core: Core, tx: Tx, threadId: string, event: Exclude<ProviderEvent, { type: 'usage.limits' }>, sink: Sink): void {
  const thread = core.store.getThread(threadId);
  if (thread === null) return;
  const capabilities = core.capabilities(thread.driverId) ?? UNKNOWN_CAPABILITIES;
  const add = (payload: ThreadEventPayload): void => {
    sink.add(threadId, payload);
  };

  switch (event.type) {
    case 'started':
      closeTools(core.store.db, threadId, sink, 'replaced');
      closeBackground(core.store.db, threadId, sink, 'all');
      add({ type: 'session.started', pid: event.pid });
      sink.setState(threadId, 'running', 'session-started');
      break;

    case 'session.ready':
      // 提供方公布了自己的会话标识。存下来，重启后续接时原样带回；这不是给人看的事件，不进事件流。
      tx.setResumeSession(threadId, event.sessionId);
      break;

    case 'exited': {
      closeTools(core.store.db, threadId, sink, 'session-exited');
      closeBackground(core.store.db, threadId, sink, 'all');
      // 进程没了，它提出、还没人处理的请求也就不存在了（FR-PRV-06）。
      closeOpenRequests(tx, threadId, 'session-exited', sink);
      core.modules.permissions.cancelOpen(threadId, 'session-exited');
      const durable = core.waits.durable(thread);
      if (!durable && !thread.statusReason?.startsWith('wait:')) core.modules.inbox.resolveThread(threadId, 'session-exited');
      // 信号编号只会是正数；有的驱动用 0 表示“不是被信号结束的”。
      const signal = event.signal !== null && event.signal > 0 ? event.signal : null;
      add({ type: 'session.exited', exitCode: event.exitCode, signal });
      // 是闲置回收主动结束的，就写明是回收，不说成“被信号杀死”。
      const requested = core.takeExitReason(threadId);
      const reason = requested ?? (signal === null ? `exited:${event.exitCode}` : `killed:${signal}`);
      // 已完成回合的验证结论不因空闲进程退出而消失。
      if (scheduled(thread) || durable) break; // 空闲进程退出不取消待发回合或用户设置的等待。
      if ((thread.status === 'running' || thread.status === 'waiting') && !pendingCheckpoint(core.store.db, threadId)) {
        leaveLettersInMailbox(core, threadId, sink);
      }
      if (!requested && event.startupFailed) sink.setState(threadId, 'failed', 'spawn-failed');
      else if (thread.statusReason === 'background:running') sink.setState(threadId, 'idle', 'background:incomplete');
      else if (thread.statusReason !== 'background:incomplete' && !thread.statusReason?.startsWith('verify:') && thread.status !== 'failed') {
        sink.setState(threadId, 'idle', reason);
      }
      // 会话都没了，“空下来再重启”也就不必了：下一条消息本来就按新模式启动。
      const pending = core.takeDeferredRestart(threadId);
      if (requested === 'restart:mode-change' || (pending && thread.status !== 'running' && thread.status !== 'waiting')) {
        deliverFollowUps(core, tx, threadId, sink);
      }
      break;
    }

    case 'error':
      add({ type: 'error', message: event.message });
      break;

    case 'notice':
      add({ type: 'notice', message: event.message });
      break;

    case 'request.cancelled': {
      // 提供方自己了结了这条请求（例如这一轮被中断）：待办撤回，留痕写明是提供方撤的，不冒充是人答的。
      core.modules.permissions.cancelRequest(threadId, event.requestId, 'provider-cancelled');
      const item = tx.findInboxItemByRequest(threadId, event.requestId);
      if (item === null || item.resolvedAt !== null) break;
      tx.resolveInboxItem(item.id, 'provider-cancelled', sink.at);
      add({
        type: 'inbox.resolved',
        itemId: item.id,
        requestId: item.requestId,
        resolution: { text: 'provider-cancelled' },
        by: 'provider',
      });
      // 没有别的请求等着人了，线程就不算“等待中”。
      if (thread.status === 'waiting' && tx.openInboxItems(threadId).length === 0) {
        sink.setState(threadId, 'running', 'request-cancelled');
      }
      break;
    }

    case 'tool.result':
      add({ ...event, outputPreview: event.outputPreview ?? null, durationMs: event.durationMs ?? null });
      break;

    case 'text.delta':
      add({ type: 'text.delta', text: event.text, ...(event.plan ? {plan:true as const} : {}) });
      break;

    case 'tool.closed':
      closeTool(core.store.db, threadId, sink, event);
      break;

    case 'tool.call':
      startTool(core.store.db, threadId, sink, {
        type: 'tool.call', callId: event.callId, name: event.name, summary: event.summary, input: event.input ?? null,
      });
      break;

    case 'usage':
      add({
        type: 'usage',
        // 固化这一轮的模型，后续切换模型不应给旧记录重新归类。
        model: event.model === undefined ? thread.model : event.model,
        ...(event.cachedTokens ? { cachedTokens: event.cachedTokens } : {}),
        ...(event.cacheWriteTokens ? { cacheWriteTokens: event.cacheWriteTokens } : {}),
        ...(event.cacheWrite1hTokens ? { cacheWrite1hTokens: event.cacheWrite1hTokens } : {}),
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        contextUsedPct: event.contextUsedPct ?? null,
      });
      break;

    case 'rateLimited':
      add({ type: 'rate.limited', resetAt: event.resetAt });
      break;

    case 'background.started':
      beginBackground(core.store.db, thread, sink, event);
      break;

    case 'background.ended':
      endBackground(core.store.db, thread, sink, event.taskId, event.outcome);
      restartWhenFree(core, threadId, sink);
      break;

    case 'permission.request': {
      // 同一请求只写入一次，重复投递不能改写原始审批内容，也不能重新挂起线程。
      if (tx.findInboxItemByRequest(threadId, event.requestId) !== null) break;
      const command = event.detail?.command ?? null;
      const paths = event.detail?.paths ?? null;
      const sourceName = event.agentName ?? null;

      // 先由权限模块按线程此刻的模式裁决（FR-PRM-01、08）。它做不到的事不会假装做到。
      const mode = event.toolName==='ExitPlanMode' || writingPlan(core.store.db,threadId) ? supervised :
        core.modules.permissions.currentMode(threadId, { projectRoot: thread.projectId, capabilities });
      const decision = core.modules.permissions.onRequest(
        {
          threadId,
          requestId: event.requestId,
          kind: event.kind,
          summary: event.summary,
          options: event.options,
          agentName: event.agentName ?? null,
          detail: { command, paths },
          optionOutcomes: event.optionOutcomes ? { ...event.optionOutcomes } : null,
        },
        { mode: mode ?? supervised },
      );
      // 自动放行的请求没有待办行，权限模块会将再次送达的请求标为已处理。
      if (decision.type === 'closed') break;
      // 无效内容不能生成卡片，否则同标识的更正请求会让旧卡一起变成可操作状态。
      if (decision.type === 'ignored') {
        add({ type: 'notice', message: '未生成审批卡：' + decision.reason });
        break;
      }
      const options = event.options.map((option) => ({
        ...option,
        ...(event.optionOutcomes?.[option.id] ? { behavior: event.optionOutcomes[option.id] } : {}),
      }));
      add({ type: 'permission.request', requestId: event.requestId, summary: event.summary, options, command, paths, sourceName });
      if (decision.type === 'auto-allow') {
        // 不建待办、不进等待，直接替人答复；留痕在权限模块里，线程里也记一笔是谁放行的。
        sink.effect(threadId, { type: 'respond', requestId: event.requestId, response: decision.answer });
        add({
          type: 'inbox.resolved',
          itemId: `auto:${event.requestId}`,
          requestId: event.requestId,
          resolution: decision.answer,
          by: `auto:${mode ?? 'supervised'}`,
        });
        break;
      }
      const card = decision.card;
      if (event.toolName === 'ExitPlanMode') markPlanExit(core.store.db,threadId,event.requestId);
      const item: InboxItem = {
        id: core.newId(),
        threadId,
        requestId: event.requestId,
        kind: 'approval',
        summary: card.summary,
        options: card.options.map((option) => ({
          ...option,
          ...(event.optionOutcomes?.[option.id] ? { behavior: event.optionOutcomes[option.id] } : {}),
        })),
        createdAt: sink.at,
        resolvedAt: null,
        resolution: null,
        detail: { command: card.command, paths: card.paths, agentName: card.agentName, recommendedOptionId: null },
      };
      tx.insertInboxItem(item);
      sink.setState(threadId, 'waiting', 'approval');
      break;
    }

    case 'question': {
      // 线程内请求标识唯一。已答复或撤回的问题再次到达，不能把线程重新挂起。
      if (tx.findInboxItemByRequest(threadId, event.requestId) !== null) break;
      const card = core.modules.inbox.questionCard(event);
      if (card === null) break;
      // 收件箱与线程使用同一份选项。只标出提供方明确给出且通过校验的推荐项。
      const options = card.options?.map(option => option.id === card.recommendedOptionId
        ? { ...option, recommended: true } : option) ?? null;
      tx.insertInboxItem({
        id: core.newId(),
        threadId,
        requestId: event.requestId,
        kind: 'question',
        // 首屏由收件箱投影压成一行，线程里保留原话。
        summary: card.fullText,
        options,
        createdAt: sink.at,
        resolvedAt: null,
        resolution: null,
        detail: { command: null, paths: null, agentName: null, recommendedOptionId: card.recommendedOptionId },
      });
      add({ type: 'question', requestId: event.requestId, summary: card.fullText, options, sourceName: null });
      sink.setState(threadId, 'waiting', 'question');
      break;
    }

    case 'turn.ended': {
      // 迟到或重复的完成事件不能代替用户重新核对工作树。
      if (pendingCheckpoint(core.store.db, threadId) || alreadyFinished(core.store.db, threadId)) break;
      closeTools(core.store.db, threadId, sink, event.reason);
      closeBackground(core.store.db, threadId, sink, 'turn');
      closeOpenRequests(tx, threadId, 'turn-ended', sink);
      core.modules.permissions.cancelOpen(threadId, 'turn-ended');
      core.modules.inbox.resolveThread(threadId, 'turn-ended');
      const turnId = String(Math.max(1, tx.currentTurn(threadId)));
      if (capabilities.supportsRollback) {
        rememberPosition(core.store.db, core.store.getThreadSpec(threadId), Number(turnId), event.providerTurnId);
      }
      const failure = saveTurnCheckpoint(core, thread, sink, turnId, event.reason);
      if (event.message !== undefined) add({ type: 'error', message: event.message });
      if (!failure) deliverFollowUps(core, tx, threadId, sink);
      break;
    }
  }
}

/** 线程没有定过模式时按最严的一档裁决。 */
const supervised: PermissionMode = 'supervised';
