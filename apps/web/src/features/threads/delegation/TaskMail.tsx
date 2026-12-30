import type { FormEvent } from 'react';
import { Button, Textarea } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { DelegationMessage, DelegationTask } from '../../../lib/transport.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { canMessage } from './tasks.ts';
import { useTaskCommand, type Context } from './useTaskCommand.ts';

const delivery = {
  delivered: ['已送达', 'Delivered'], pending: ['等待送达', 'Pending'], mailbox: ['未确认送达，仅留存', 'Stored · delivery unconfirmed'],
};

export function TaskMail({ task, context, messages, writable, recipient }: {
  recipient?: string;
  task: DelegationTask; context: Context; messages: DelegationMessage[]; writable: boolean;
}) {
  const en = useLocale() === 'en';
  const attemptId = task.attempts.at(-1)?.id;
  const key = 'mail.' + task.taskId + '.' + (attemptId ?? '');
  const [text, setText] = useVisitState(key, '', 'tasks.' + context.threadId, 'thread');
  const command = useTaskCommand(context, key, 'thread');
  const editable = writable && !task.waitingForInstall && !!task.childThreadId && canMessage(task.state) &&
    !(task.parentThreadId === context.threadId && task.waitingForCheckpoint);
  if (!messages.length && !editable) return null;
  const toChild = task.parentThreadId === context.threadId;
  const peer = toChild ? (en ? 'Child chat' : '子对话') : (en ? 'Parent chat' : '主对话');
  const addressee = toChild && task.taskNumber ? peer + ' #' + task.taskNumber : peer;
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!editable || !text.trim()) return;
    const sent = await command.run({ method: 'delegation.message', params: { taskId: task.taskId, text: text.trim(), attemptId } });
    if (sent) setText('');
  };
  return <section className="m-task-mail" data-task-mail="">
    {editable && <h4>{en ? 'To ' : '发给'}{addressee}{recipient && <> · <bdi data-task-recipient="">{recipient}</bdi></>}</h4>}
    {!!messages.length && <details className="m-task-mail__history">
      <summary data-delivery={messages.at(-1)!.delivery}>{en ? 'Messages' : '协作记录'} · {messages.length}
        <small>{delivery[messages.at(-1)!.delivery][en ? 1 : 0]}</small>
      </summary>
      <ol>{messages.map(m => {
      const mine = m.fromThreadId === context.threadId;
      const attempt = task.attempts.length > 1 && task.attempts.find(a => a.id === m.attemptId);
      return <li key={m.id} data-mine={mine} data-delivery={m === messages.at(-1) ? undefined : m.delivery}>
        <small>{mine ? (en ? 'Sent to ' : '发给') + peer : (en ? 'From ' : '来自') + peer} · {delivery[m.delivery][en ? 1 : 0]}
          {attempt && (en ? ' · Attempt ' + attempt.n : ' · 第 ' + attempt.n + ' 次')}</small>
        <p dir="auto">{m.text}</p>
      </li>;
    })}</ol></details>}
    {editable && <form onSubmit={e => void send(e)}>
      <Textarea data-task-message="" rows={2} value={text} onChange={e => setText(e.target.value)} maxLength={16000}
        aria-label={(en ? 'Message to ' + addressee : '给' + addressee + '的消息') + (recipient ? ' · ' + recipient : '')} placeholder={en ? 'Message ' + peer : '发给' + peer + '，可追加要求或补充信息'}
        disabled={command.busy} />
      {command.error && <p role="alert">{command.error}</p>}
      <div className="m-task-actions">
        <small>{en ? 'Messages never approve requests.' : '消息不会代替审批。'}</small>
        <Button type="submit" variant="secondary" size="sm" data-task-send="" disabled={command.disabled || !text.trim()}>
          {en ? 'Send to ' + peer : '发给' + peer}
        </Button>
      </div>
    </form>}
  </section>;
}
