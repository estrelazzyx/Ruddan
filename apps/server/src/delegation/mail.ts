import { randomUUID } from 'node:crypto';
import { RpcError, type DelegationMessage } from '@marina/contracts';
import { requireLiveThread } from '../managed.ts';
import { awaitingInstall, latest, type TaskJournal } from './journal.ts';

function read(journal: TaskJournal, id: string): DelegationMessage {
  const record = journal.db.prepare('SELECT id, task AS taskId, sender AS fromThreadId, recipient AS toThreadId, ' +
    'text, created AS createdAt, delivery, attempt AS attemptId FROM delegation_mail ' +
    'LEFT JOIN delegation_mail_attempts ON letter=id WHERE id=?').get(id);
  if (!record) throw new RpcError('not_found', '消息不存在。');
  return record as unknown as DelegationMessage;
}

/** 主机重启不唤醒旧收件人。只凭已提交的发送回执确认交付，撤掉仍会被追问队列取走的旧信。 */
export function recoverMail(journal: TaskJournal) {
  const { core, db } = journal;
  const pending = db.prepare(`SELECT d.id,d.recipient,m.status FROM delegation_mail d
    LEFT JOIN thread_messages m ON m.thread_id=d.recipient AND m.message_key=d.id
    WHERE d.delivery='pending' OR (d.delivery='mailbox' AND m.status='pending')`).all();
  if (!pending.length) return;
  const confirmed = db.prepare(`SELECT 1 FROM events WHERE stream_id=? AND json_extract(payload,'$.type')='message.delivery'
    AND json_extract(payload,'$.messageId')=? AND json_extract(payload,'$.state')='sent' LIMIT 1`);
  const settle = db.prepare('UPDATE delegation_mail SET delivery=? WHERE id=?');
  core.jobUpdate(sink=>{
    for (const row of pending) {
      const recipient = String(row.recipient), id = String(row.id);
      const sent = row.status !== 'pending' && !!confirmed.get(recipient, id);
      settle.run(sent?'delivered':'mailbox',id);
      if (row.status !== 'pending') continue;
      core.modules.threads.queue.cancel(recipient,id,sink.at);
      if (!sent) sink.add(recipient,{type:'message.delivery',messageId:id,state:'failed',
        detail:'主机重启，未送出的协作消息保留在邮箱，请先核对。'});
    }
  });
}

export function receipt(journal: TaskJournal, thread: string, id: string, status: string) {
  const delivery = status === 'sent' ? 'delivered' : 'mailbox';
  const updated = journal.db.prepare("UPDATE delegation_mail SET delivery=? WHERE id=? AND recipient=? AND delivery='pending' RETURNING sender")
    .get(delivery, id, thread);
  if (!updated) return;
  const sender = String(updated.sender);
  const existing = journal.receiptNotices.get(sender);
  const counts = existing ?? { sent: 0, stored: 0 };
  if (delivery === 'delivered') counts.sent++;
  else counts.stored++;
  // 同一次写入在一个提交里逐封记回执，发送方的对话只需一条汇总。
  if (existing) return;
  journal.receiptNotices.set(sender, counts);
  queueMicrotask(() => {
    journal.receiptNotices.delete(sender);
    if (!journal.db.isOpen) return;
    const parts: string[] = [];
    if (counts.sent) parts.push((counts.sent === 1 ? '' : counts.sent + ' 条') + '协作消息已送达');
    if (counts.stored) parts.push((counts.stored === 1 ? '' : counts.stored + ' 条') + '未确认送达，消息保留在协作记录中');
    journal.core.commit(sender, [{ type: 'notice', message: '[Ruddan] ' + parts.join('。') }]);
  });
}

export async function deliver(journal: TaskJournal, input: { threadId: string; taskId: string; commandId: string; text: string; attemptId?: string }) {
  const { core, db } = journal;
  const { threadId, taskId, commandId, text } = input;
  const previous = journal.replay(commandId, input);
  if (previous) return read(journal, previous);
  const row = journal.byId(taskId);
  if (!row.child || (threadId !== row.input.threadId && threadId !== row.child)) {
    throw new RpcError('permission_denied', '只能在直属父子对话之间发送协作消息。');
  }
  if (awaitingInstall(row.task) || !['running','waiting','completed'].includes(row.task.state)) {
    throw new RpcError('conflict', '当前任务不能接收消息。');
  }
  const attemptId = latest(row).id;
  if (input.attemptId !== undefined && attemptId !== input.attemptId) {
    throw new RpcError('conflict', '此任务已开始另一次尝试，请刷新后核对收件人。');
  }
  const recipient = threadId === row.child ? row.input.threadId : row.child;
  requireLiveThread(core, threadId);
  const target = requireLiveThread(core, recipient);
  const terminal = core.capabilities(target.driverId)?.output !== 'structured';
  // 同一收件人的信保存在共享的持久队列里，等取信时再合并。禁止把协作信作为待办反馈。
  const id = 'rd-mail-' + randomUUID();
  core.jobUpdate(sink => {
    journal.remember(commandId, input, id);
    db.prepare('INSERT INTO delegation_mail VALUES(?,?,?,?,?,?,?)')
      .run(id, taskId, threadId, recipient, text, sink.at, terminal ? 'mailbox' : 'pending');
    db.prepare('INSERT INTO delegation_mail_attempts(letter,attempt) VALUES(?,?)').run(id, attemptId);
    sink.add(threadId, { type: 'notice', message: terminal ? '[Ruddan] 消息已留存在邮箱，不会输入对方终端' : '[Ruddan] 协作消息已排队' });
    sink.add(recipient, { type: 'notice', message: '[Ruddan] 收到协作消息' });
  });
  if (!terminal) {
    const response = await core.execute({
      type: 'thread.send', threadId: recipient, text: '[协作消息] ' + text, commandId: id,
      followUp: 'queue',
    });
    if (!response.ok) receipt(journal, recipient, id, 'failed');
  }
  return read(journal, id);
}
