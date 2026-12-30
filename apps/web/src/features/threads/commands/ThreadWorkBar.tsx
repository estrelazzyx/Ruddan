import { useRef, useState } from 'react';
import { Icon } from '../../../app/shell/Icon.tsx';
import { Button, useToast } from '@marina/ui';
import type { ThreadWork, GoalAction } from '@marina/contracts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransport } from '../../../app/transport.tsx';
import { newClientId } from '../shared/format.ts';
import { toTransportError } from '../shared/hooks.ts';

export function ThreadWorkBar(props: {
  threadId: string; work: ThreadWork; disabled: boolean; canExecute: boolean; onChange: () => void;
}) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const { toast } = useToast();
  const { threadId, work: { goal, plan } } = props;
  const [busy, setBusy] = useState(false);
  const request = useRef<{key: string; id: string} | null>(null);
  const act = async (action: GoalAction | 'execute') => {
    if (busy || props.disabled) return;
    const key = JSON.stringify([threadId,action,action === 'execute' ? plan?.id : goal?.version]);
    if (request.current?.key !== key) request.current = { key, id: newClientId() };
    const id = request.current.id;
    setBusy(true);
    try {
      if (action === 'execute') {
        if (!props.canExecute || plan?.state !== 'ready') return;
        const sent = await client.call('thread.send', {threadId, clientMessageId: id, approvedPlan: plan.id,
          text: en ? 'Implement the reviewed plan and verify the result.' : '请按已确认的计划执行并验证结果。'});
        if (sent.warning) toast({ title:sent.warning, tone:'warning' });
      } else if (goal) {
        await client.call('thread.goal', { threadId, action, commandId: id, expectedVersion: goal.version });
      }
    } catch (error) {
      toast({ title:toTransportError(error).message, tone:'danger' });
    } finally { props.onChange(); setBusy(false); }
  };
  const goalButton = (action: GoalAction, label: string) => <Button type="button" size="sm" variant="ghost"
    data-goal-action={action} disabled={props.disabled || busy} onClick={() => void act(action)}>{label}</Button>;
  return <>
    {goal && <div className="m-work-bar" data-goal-state={goal.state}>
      <details>
        <summary title={goal.text}>
          <b>{goal.state === 'paused' ? (en ? 'Paused' : '已暂停') : goal.state === 'completed'
            ? (en ? 'Done' : '已完成') : (en ? 'Goal' : '目标')}</b>
          <span>{goal.text}</span>
        </summary>
        <p>{goal.text}</p>
        {goal.state !== 'completed' && goalButton('clear', en ? 'Remove goal' : '移除目标')}
      </details>
      {goal.state === 'active' ? goalButton('pause', en ? 'Pause' : '暂停')
        : goalButton('resume', en ? 'Resume' : '恢复')}
      {goal.state === 'completed' ? goalButton('clear', en ? 'Remove' : '移除')
        : goalButton('finish', en ? 'Done' : '完成')}
    </div>}
    {plan && <div className="m-work-bar" data-plan-card={plan.state}>
      {plan.state === 'ready' ? <details key={plan.id}>
        <summary data-plan-review=""><Icon name="down" size={14} />
          <b>{en ? 'Review plan' : '核对计划'}</b>
          <span>{en ? 'Or request changes' : '可继续修改'}</span>
        </summary>
        <p data-plan-body="">{plan.body}</p>
      </details> : <span role="status">{plan.state === 'writing' ? (en ? 'Planning…' : '正在制定计划…') :
        en ? 'No final plan yet. Add details or switch to Chat.' : '尚未确认方案，可补充要求或切回对话。'}</span>}
      {plan.state === 'ready' && <Button type="button" size="sm" variant="primary"
        disabled={busy || props.disabled || !props.canExecute} data-plan-execute=""
        title={!props.canExecute ? (en ? 'Clear draft changes to execute this plan' : '请先处理草稿和模型变更') : undefined}
        onClick={() => void act('execute')}>{en ? 'Execute plan' : '执行计划'}</Button>}
    </div>}
  </>;
}
