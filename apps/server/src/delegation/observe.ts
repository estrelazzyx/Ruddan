import type { EventPayload } from '@marina/contracts';
import { awaitingInstall, holding, latest, ledgerFor, type RecordTask, type TaskJournal } from './journal.ts';

type Fact = { seq: number; payload: string };

// pending_checkpoints 与失败事件同事务写入，且必须仍指向当前回合。
function waitingForSave(journal: TaskJournal, child: string) {
  return !!journal.db.prepare('SELECT 1 FROM pending_checkpoints c JOIN threads t ON t.id=c.thread_id ' +
    'WHERE t.id=? AND t.archived=0 AND c.turn_id=CAST(max(1,t.turn_count) AS TEXT)').get(child);
}

function excerpt(journal: TaskJournal, child: string, begin: number, end: number) {
  // 限制从库中取出的行数和每行大小。结论只用于展示，不拼进父线程的输入。
  const parts = journal.db.prepare("SELECT substr(json_extract(payload,'$.text'),-2048) AS text FROM events " +
    "WHERE stream_id=? AND seq>? AND seq<=? AND json_extract(payload,'$.type')='text.delta' ORDER BY seq DESC LIMIT 200")
    .all(child, begin, end);
  return parts.reverse().map(row => row.text).join('').trim().slice(-2048) || null;
}

/** 只重放尚未对账的持久事件。turn.started 是本机提交请求，并不能证明智能体已启动。 */
export function observeTask(journal: TaskJournal, row: RecordTask) {
  const { core, db } = journal;
  const { child, task } = row;
  if (!child || !holding(task) || task.state === 'unknown' || awaitingInstall(task)) return;
  const events = db.prepare("SELECT seq,payload FROM events WHERE stream_id=? AND seq>? AND json_extract(payload,'$.type') " +
    "IN ('thread.state','session.started','session.exited','permission.request','question','error','turn.end','message.delivery') ORDER BY seq")
    .all(child, row.cursor) as unknown as Fact[];
  if (!events.length) return;

  const ledger = ledgerFor(row, core.now());
  const id = task.id, attempt = latest(row).id;
  const state = () => ledger.get(id)!.state;
  const started = () => { if (state() === 'starting') ledger.markStarted(id, attempt); };
  const fail = (why: string) => {
    if (state() === 'starting') ledger.markStartFailed(id, attempt, why);
    else ledger.markFailed(id, attempt, why);
  };
  let error = '';
  let endedAt = 0;
  // 已结束的回合可能仍在等待保存。进程退出不能代替补存的结果。
  let saving = !!row.saving;
  for (const item of events) {
    row.cursor = item.seq;
    const p = JSON.parse(item.payload) as EventPayload;
    if (state() === 'stopping') {
      if (p.type === 'session.exited') {
        ledger.confirmStopped(id, attempt, p.signal ? { kind: 'signaled', signal: String(p.signal) }
          : { kind: 'exited', code: p.exitCode });
        break;
      }
      continue;
    }
    if (p.type === 'session.started') started();
    if (p.type === 'error' && p.responseUnconfirmed) {
      ledger.markUnknown(id, attempt, '智能体未确认收到答复，请先核实子对话。');
      break;
    }
    if (p.type === 'error') error = p.message.slice(0, 380);
    if (p.type === 'message.delivery' && p.messageId === 'rd-task-send-' + attempt) {
      if (p.state === 'unconfirmed') {
        ledger.markUnknown(id, attempt, '无法确认消息是否送达，未自动重发。');
        break;
      }
      if (p.state === 'failed') {
        fail(error || p.detail?.slice(0, 380) || '提供方未接收委派。');
        break;
      }
      // 重试可能复用仍在运行的原会话。此时不会再有启动事件，以这次尝试自己的送达回执为准。
      if (task.attempts.length > 1 && core.hasSession(child)) started();
    }
    if (p.type === 'permission.request' || p.type === 'question') {
      started();
      if (state() === 'running') ledger.markWaiting(id, p.type === 'question' ? '等待回答' : '等待人工审批');
    }
    if (p.type === 'turn.end') {
      saving = false;
      if (p.reason !== 'completed') {
        fail(error || (p.reason === 'stopped' ? '回合被中断' : '智能体未完成任务'));
        break;
      }
      started();
      endedAt = item.seq;
    }
    if (p.type === 'session.exited') {
      if (saving || (state() === 'waiting' && waitingForSave(journal, child))) continue;
      fail(error || '任务完成前智能体已退出，退出码 ' + p.exitCode);
      break;
    }
    if (p.type !== 'thread.state') continue;
    if (p.reason === 'recovered' || p.reason === 'background:incomplete') {
      ledger.markUnknown(id, attempt, '无法证实任务是否完成，请核实子对话。');
      break;
    }
    if (p.reason === 'checkpoint-failed') {
      saving = true;
      started();
      if (state() === 'running') ledger.markWaiting(id, '请在子对话中补存检查点，无需重新发送。');
    } else if (p.status === 'failed' || p.reason === 'provider:cancelled') {
      fail(error || p.reason || '启动失败');
      break;
    } else if (p.status === 'waiting') {
      started();
      if (state() === 'running') ledger.markWaiting(id, '等待处理');
    } else if (p.status === 'running' && state() === 'waiting') ledger.markRunning(id);
    else if (p.reason === 'background:running') {
      started();
      if (state() === 'waiting') ledger.markRunning(id);
    } else if (p.reason === 'turn:completed' && (endedAt || state() === 'running' || state() === 'waiting')) {
      const thread = core.store.getThread(child);
      if (thread?.status === 'running' || thread?.status === 'waiting' || core.hasBackground(child)) continue;
      row.result = excerpt(journal, child, row.first, endedAt || item.seq);
      ledger.complete(id, attempt);
      break;
    }
  }
  if (saving) row.saving=true;
  else delete row.saving;
  if (task.state === state() && task.reason === ledger.get(id)?.reason) journal.write(row);
  else core.jobUpdate(sink => journal.transition(row, ledger, sink));
}

export function recoverTask(journal: TaskJournal, taskId: string) {
  const row = journal.byId(taskId);
  observeTask(journal, row);
  if (!holding(row.task) || row.task.state === 'unknown') return;
  if (row.child && awaitingInstall(row.task) && !journal.core.store.getReceipt('rd-task-send-' + latest(row).id)) return;
  if (row.child && row.task.state === 'waiting' && waitingForSave(journal, row.child)) return;
  const id = latest(row).id;
  const ledger = ledgerFor(row, journal.core.now());
  if (!row.child && row.task.state === 'starting') ledger.markStartFailed(taskId, id, '服务在建立子对话前已关闭。');
  else ledger.markUnknown(taskId, id, '服务曾重启，未自动重试。请先核实任务状态。');
  journal.core.jobUpdate(sink => journal.transition(row, ledger, sink));
}
