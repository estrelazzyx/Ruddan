import { useRef } from 'react';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { DelegationControl, DelegateTaskInput } from '../../../lib/transport.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { newClientId } from '../shared/format.ts';
import { toTransportError } from '../shared/hooks.ts';

type Request =
  | { method: 'thread.stop'; params: Record<string, never> }
  | { method: 'delegation.create'; params: Omit<DelegateTaskInput, 'threadId' | 'commandId'> }
  | { method: 'delegation.control'; params: Omit<DelegationControl, 'threadId' | 'commandId'> }
  | { method: 'delegation.message'; params: { taskId: string; text: string; attemptId?: string } };

export type Context = { threadId: string; reload: () => void; stale: boolean; canCreate: boolean; canResume?: boolean };
type Attempt = { key: string; id: string };

// 只接受主动提交。断线或回执丢失后保留输入，同一操作由人再次提交时沿用原标识。
export function useTaskCommand(context: Context, name: string, anchor: 'thread' | 'visit' = 'visit') {
  const { threadId, reload, stale } = context;
  const client = useTransport();
  const online = useTransportStatus() === 'online';
  const en = useLocale() === 'en';
  const lock = useRef(false);
  const scope = 'tasks.' + threadId;
  const [busy, setBusy] = useVisitState(name + '.busy', false, scope, anchor);
  const [attempt, remember] = useVisitState<Attempt | null>(name + '.attempt', null, scope, anchor);
  const [error, show] = useVisitState(name + '.error', '', scope, anchor);
  const disabled = !online || stale || busy;
  const run = async (request: Request) => {
    if (disabled || lock.current || !client.supports(request.method)) return;
    lock.current = true;
    const key = JSON.stringify(request);
    const commandId = attempt?.key === key ? attempt.id : newClientId();
    const base = { threadId, commandId };
    show('');
    setBusy(true);
    remember({ key, id: commandId });
    try {
      const result = await client.call(request.method, { ...base, ...request.params });
      remember(null);
      if ('accepted' in result) {
        if (!result.accepted) show(en ? 'Nothing to stop. Check the latest status.' : '没有可停止的任务，请核对最新进度。');
        return result.accepted ? threadId : undefined;
      }
      return 'task' in result ? result.task.taskId : result.message.taskId;
    } catch (failure) {
      const issue = toTransportError(failure);
      const uncertain = issue.code === 'outcome_unknown' || client.connectionState !== 'online';
      if (!uncertain) remember(null);
      show(uncertain ? (en ? 'No receipt. Check the task before trying again.' : '未收到回执，请先核对任务状态，再决定是否重试。')
        : en ? 'Could not complete this action. Check the current task and agent. (' + issue.code + ')' : issue.message);
    } finally {
      lock.current = false;
      setBusy(false);
      reload();
    }
  };
  return { busy, disabled, run, error, unconfirmed: !!attempt };
}
