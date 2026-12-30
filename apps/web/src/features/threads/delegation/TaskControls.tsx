import { useState } from 'react';
import { Button, Input } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { WorkspaceInstall, installationAllowsSend } from '../detail/WorkspaceInstall.tsx';
import type { DelegationControl, DelegationTask, WorktreeInstallation } from '../../../lib/transport.ts';
import { actions, exitCode } from './tasks.ts';
import { useTaskCommand, type Context } from './useTaskCommand.ts';

type Action = DelegationControl['action'];
const labels: Record<Action, [string, string]> = {
  stop: ['停止任务', 'Stop task'], reset: ['解除熔断', 'Reset breaker'], retry: ['重新启动', 'Retry'],
  confirmRunning: ['核实在运行', 'Verify running'], confirmStopped: ['核实已退出', 'Verify exit'],
};

export function TaskControls({ task, context, onRetry }: {
  task: DelegationTask; context: Context; onRetry: () => void;
}) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const [install, setInstall] = useState<WorktreeInstallation | null>(null);
  const attempt = task.attempts.at(-1);
  const [review, select] = useState<{ action: Action; id: string } | null>(null);
  const [exit, setExit] = useState('');
  const command = useTaskCommand(context, 'control.' + task.taskId);
  if (!attempt) return null;
  const choices = actions(task.state, !!task.childThreadId).filter(action => action !== 'retry' || context.canCreate);
  const gate = task.waitingForInstall && task.childThreadId;
  const local = !!gate && !client.session && client.supports('workspace.installInfo');
  if (gate && context.canResume && (local ? install?.threadId === gate && installationAllowsSend(install) : task.installReady)) {
    choices.unshift('retry');
  }
  if (!choices.length) return null;
  const reviewing = review?.id === attempt.id && choices.includes(review.action) ? review.action : null;
  const code = exitCode(exit);
  const submit = async (action: Action) => {
    if (!choices.includes(action) || (action === 'confirmStopped' && code === undefined)) return;
    const id = await command.run({ method: 'delegation.control', params: {
      taskId: task.taskId, attemptId: attempt.id, action, ...(action === 'confirmStopped' ? { exitCode: code } : {}),
    } });
    if (id) {
      select(null);
      if (action === 'retry') onRetry();
    }
  };
  return <div className="m-task-controls">
    {local && gate && !reviewing &&
      <WorkspaceInstall key={gate} taskThreadId={gate} revision={task.updatedAt} onChange={setInstall} />}
    {task.state === 'unknown' && <p className="m-task-warning">
      {en ? 'No confirmed exit. Verify the process on the host before updating this attempt.'
        : '还没有可靠的退出记录。请先在主机上核实进程，再更新这次尝试。'}
    </p>}
    {task.state === 'circuitOpen' && <p className="m-task-warning">
      {en ? 'Check the cause before resetting. Resetting does not restart the task.'
        : '请先排查失败原因。解除熔断后仍需手动启动。'}
    </p>}
    {!reviewing ? <div className="m-task-actions">{choices.map(action =>
      <Button key={action} type="button" size="sm" variant="secondary" data-task-action={action} disabled={command.disabled}
        onClick={() => {
          if (action === 'retry' || action === 'reset') void submit(action);
          else { select({ action, id: attempt.id }); setExit(''); }
        }}>{gate && action === 'retry' ? (en ? 'Continue task' : '继续任务') : labels[action][en ? 1 : 0]}</Button>)}</div> :
      <div className="m-task-review">
        {reviewing === 'stop' ? <p>{en ? 'Stop this task and all its subtasks?' : '停止此任务和它的所有子任务？'}</p>
          : reviewing === 'confirmRunning' ? <p>{en ? 'Have you verified that this attempt is still running?' : '已在主机上核实本次尝试仍在运行？'}</p>
          : <label>{en ? 'Verified exit code' : '已核实的退出码'}
            <Input data-task-exit="" value={exit} placeholder={en ? 'Signed 32-bit integer' : '32 位有符号整数'}
              autoComplete="off" onChange={e => setExit(e.target.value)} disabled={command.busy}
              aria-invalid={!!exit && code === undefined} />
            {!!exit && code === undefined && <small role="alert">{en ? 'Enter an integer from −2147483648 to 2147483647.'
              : '请输入 −2147483648 至 2147483647 之间的整数。'}</small>}
          </label>}
        <div className="m-task-actions">
          <Button type="button" size="sm" variant="ghost" disabled={command.busy} onClick={() => select(null)}>{en ? 'Cancel' : '取消'}</Button>
          <Button type="button" size="sm" variant={reviewing === 'stop' ? 'danger' : 'primary'}
            data-task-confirm={reviewing} onClick={() => void submit(reviewing)}
            disabled={command.disabled || (reviewing === 'confirmStopped' && code === undefined)}>
            {reviewing === 'stop' ? (en ? 'Confirm stop' : '确认停止') : (en ? 'Confirm status' : '确认状态')}
          </Button>
        </div>
      </div>}
    {command.error && <p role="alert">{command.error}</p>}
  </div>;
}
