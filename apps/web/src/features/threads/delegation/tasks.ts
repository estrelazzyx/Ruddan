import type { DelegationControl, DelegationListing, DelegationState, DelegationTask, ProviderCapabilities, ProviderChoice, ThreadSummary } from '../../../lib/transport.ts';
import { modelSources } from '../models/sources.ts';
import { claudeEffortLevels, codexEffortLevels } from '@marina/contracts';
import { sameSource, type ModelChoice, type ModelSource } from '../models/choice.ts';

type Block = NonNullable<DelegationListing['createBlocked']>;
export type TaskTarget = Pick<DelegationControl, 'taskId' | 'attemptId'>;

// 由主机判断祖先、配额和机器人来源。旧主机仍可用本地已有的只读信息限制入口。
export const blockedHints: Record<Block, [string, string]> = {
  trigger: ['定时或 Webhook 任务不能再委派。请从普通对话新建。', 'Scheduled and webhook tasks cannot delegate. Start from a regular chat.'],
  im: ['机器人对话不能再委派任务。请从普通对话新建。', 'Bot chats cannot delegate tasks. Start from a regular chat.'],
  depth: ['已达到委派层数上限。请从上一级对话新建。', 'Delegation depth reached. Start from a parent chat.'],
  capacity: ['主机上的任务数已达上限。待任务结束后刷新。', 'The host is at capacity. Refresh after a task ends.'],
  ancestor: ['上级任务当前无法继续委派。请先在父对话中核实。', 'An upstream task is unavailable. Check the parent chat first.'],
  archived: ['对话已归档，仅可查看任务。', 'This chat is archived. Tasks are read only.'],
  workspace: ['工作树已清理，仅可查看任务。', 'The worktree has been removed. Tasks are read only.'],
};

export function locateAttempt(tasks: readonly DelegationTask[], target: TaskTarget) {
  const task = tasks.find(t => t.taskId === target.taskId);
  const attempt = task?.attempts.find(a => a.id === target.attemptId);
  if (!task || !attempt) return null;
  return { task, attempt, current: task.attempts.at(-1)?.id === attempt.id };
}

export { states } from './states.ts';

// 任务标题描述的是受派的工作。子对话向上汇报时，只能用同一条父子关系给出的主对话标题。
export function peerTitle(source: Pick<ThreadSummary,'id'|'delegatedFrom'|'parentTitle'>,
  task: Pick<DelegationTask,'parentThreadId'|'childThreadId'|'title'>) {
  if (source.id === task.parentThreadId) return task.title;
  return source.id === task.childThreadId && source.delegatedFrom === task.parentThreadId
    ? source.parentTitle?.trim() || undefined : undefined;
}

export function canMessage(state: DelegationState) {
  return state === 'running' || state === 'waiting' || state === 'completed';
}

export function actions(state: DelegationState, child: boolean): DelegationControl['action'][] {
  switch (state) {
    case 'starting': case 'running': case 'waiting': return ['stop'];
    case 'pending': case 'failed': return ['retry'];
    case 'circuitOpen': return ['reset'];
    case 'unknown': return child ? ['confirmRunning', 'confirmStopped'] : ['confirmStopped'];
    default: return [];
  }
}

export function exitCode(text: string) {
  const input = text.trim();
  if (!/^-?\d+$/.test(input)) return undefined;
  const value = Number(input);
  return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 ? value : undefined;
}

// 服务只接受有默认程序或已登记账号、支持监督及回合结束事件的智能体。
// 创建子对话时只支持启动模型，不能用单条消息的切换能力代替。
export function taskSources(
  adapters: readonly { id: string; capabilities: ProviderCapabilities }[],
  profiles: readonly ProviderChoice[], current: ModelSource, en: boolean,
) {
  return modelSources(adapters, profiles, current, 'create', en)
    .filter(({ driverId, instanceId, capabilities: c }) =>
      (instanceId || ['claude', 'codex', 'opencode'].includes(driverId)) && c.detectsTurnEnds &&
      (!c.permissionModes.length || c.permissionModes.includes('supervised')))
    .map(s => s.capabilities.supportsModelSelection || !s.capabilities.supportsTurnModel ? s
      : { ...s, capabilities: { ...s.capabilities, supportsTurnModel: false } });
}

// 新委派沿用可用的父模型，强度由用户在委派单中指定。恢复草稿时能力改变，必须重新确认。
export function taskChoice(sources: ModelSource[], parent: ModelChoice, draft: ModelChoice | null) {
  const wanted = draft ?? parent;
  const match = sources.find(s => sameSource(s, wanted));
  const current = match ?? sources[0];
  const model = match?.capabilities.supportsModelSelection ? wanted.model : null;
  const levels = match?.driverId === 'claude' ? claudeEffortLevels(model)
    : match?.driverId === 'codex' ? codexEffortLevels(model) : [];
  const effort = draft?.effort && match?.capabilities.supportsTurnEffort && levels.includes(draft.effort)
    ? draft.effort : undefined;
  const missing = !!draft && !match;
  const changed = !!draft && !!match && (draft.model !== model || draft.effort !== effort);
  return { current, model, effort, missing, changed };
}
