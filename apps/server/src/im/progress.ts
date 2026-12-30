import { randomBytes } from 'node:crypto';
import { imTaskLabel, type ImTaskState, type ImTaskSummary } from '@marina/contracts';
import type { Bindings, Rule } from './bindings.ts';
import { HISTORY_WINDOW } from './retention.ts';
import { DAY } from './relay/protocol.ts';

/** 仅表示机器人发起的第一轮。回执结论与后来在 Ruddan 中继续的对话分开。 */
export type JobOutcome = 'ready' | 'failed' | 'stopped' | 'unknown';

export function newTaskRef(repo: Bindings): string {
  const exists = repo.db.prepare('SELECT 1 FROM im_jobs WHERE task_ref=?');
  for (let i=0;i<4;i++) {
    const ref = 'R-' + randomBytes(5).toString('hex').toUpperCase();
    if (!exists.get(ref)) return ref;
  }
  throw new Error('Could not allocate a bot task reference');
}

export function taskRef(repo: Bindings, rule: Rule, chat: string, thread: string): string | null {
  const row = repo.db.prepare('SELECT task_ref FROM im_jobs WHERE binding=? AND revision=? AND chat=? AND thread=?')
    .get(rule.id,rule.revision,chat,thread);
  return typeof row?.task_ref === 'string' ? row.task_ref : null;
}

export function privateProgress(en: boolean): string {
  return en ? 'Task details are private. Check progress in Ruddan.' : '隐私保护已开启，请到 Ruddan 查看进度。';
}

type Row = {
  task_ref: string | null; outcome: JobOutcome | null; active: number;
  turn_count: number | null; state: string | null; state_reason: string | null; kind: string | null;
};
function state(row: Row): ImTaskState {
  if (!row.active) return row.outcome ?? 'unknown';
  if (row.turn_count === null || row.turn_count > 1) return 'unknown';
  if (row.state_reason === 'checkpoint-failed') return 'checkpoint';
  if (row.kind === 'approval' || row.kind === 'question') return row.kind;
  if (row.outcome === 'unknown') return 'unknown';
  if (row.state === 'waiting') return 'waiting';
  if (row.state === 'running' || row.state_reason === 'background:running') return 'running';
  return row.turn_count === 0 ? 'starting' : 'unknown';
}

const projection = `SELECT j.thread,j.task_ref,j.outcome,j.active,
  coalesce(i.at,(SELECT g.received FROM im_run_guards g WHERE g.input=j.input)) AS at,t.turn_count,t.state,t.state_reason,
  (SELECT kind FROM inbox_items WHERE thread_id=t.id AND resolved_at IS NULL
    AND kind IN ('question','approval') ORDER BY created_at LIMIT 1) AS kind
  FROM im_jobs j LEFT JOIN im_inputs i ON i.id=j.input
  LEFT JOIN threads t ON t.id=j.thread AND j.active=1 AND t.turn_count<=1`;

/** 本机可追溯当前和历史版本。每个绑定同时运行上限为 12，进行中的任务优先展示。 */
export function localTasks(repo: Bindings, bindingId: string): ImTaskSummary[] {
  const rows = repo.db.prepare(`${projection} WHERE j.binding=?
    ORDER BY j.active DESC,j.rowid DESC LIMIT 12`).all(bindingId) as unknown as (Row & {thread:string;at:number|null})[];
  return rows.map(row=>({bindingId,threadId:row.thread,taskRef:row.task_ref,startedAt:row.at??0,state:state(row)}));
}

/**
 * 每次出站前按已验证的入站记录重新查询。重发也只汇报当前状态，不重放旧状态。
 * 只读同一配置版本、会话、发起人的任务。没有消息正文、路径、标题或审批令牌。
 */
export function statusText(repo: Bindings, rule: Rule, chat: string, inputId: string, ref: string): string | null {
  const query = repo.db.prepare(`SELECT actor FROM im_inputs WHERE id=? AND binding=? AND revision=? AND chat=?
    AND action='status' AND state='replied'`).get(inputId,rule.id,rule.revision,chat);
  if (!query || typeof query.actor !== 'string' || !rule.senderIds.includes(query.actor)) return null;
  if (ref !== '*' && !/^R-[0-9A-F]{10}$/.test(ref)) return null;
  // 使用入站记录的接收次序。原始记录过期或绑定改变时不再返回旧任务。
  const since = repo.core.now() - HISTORY_WINDOW;
  const rows = repo.db.prepare(`${projection}
    WHERE j.binding=? AND j.revision=? AND j.chat=? AND j.actor=? AND j.task_ref IS NOT NULL
    AND i.at>=? ${ref==='*' ? '' : 'AND j.task_ref=?'}
    ORDER BY i.rowid DESC LIMIT 5`).all(rule.id,rule.revision,chat,query.actor,since,
      ...(ref==='*'?[]:[ref])) as unknown as Row[];
  const en = rule.locale === 'en';
  const lines = rows.map(row=>row.task_ref + ' · ' + imTaskLabel(state(row),rule.locale));
  // 创建对话之前还没有任务号。只给列表查询返回本人在原会话的数量，绝不把先前隐藏的派活补回。
  if (ref === '*') {
    const pending = repo.db.prepare(`SELECT sum(state='working') AS preparing, sum(state='queued') AS queued, sum(state='held') AS held
      FROM im_inputs WHERE binding=? AND revision=? AND chat=? AND actor=? AND at>=?
        AND action='run' AND state IN ('queued','working','held') AND thread IS NULL AND content IS NOT NULL
        AND (state<>'held' OR at>?) AND coalesce(json_extract(content,'$.privateAtReceipt'),0)=0`)
      .get(rule.id,rule.revision,chat,query.actor,since,repo.core.now()-DAY);
    const preparing = Number(pending?.preparing), queued = Number(pending?.queued);
    const info: string[] = [];
    if (preparing) info.push(en ? preparing + ' preparing' : '准备中 ' + preparing + ' 项');
    if (queued) info.push(en ? queued + ' queued' : '排队中 ' + queued + ' 项');
    const held=Number(pending?.held);
    if (held) info.push(en?held+' awaiting host review':'待主机核对 '+held+' 项');
    if (info.length) lines.unshift(info.join(' · '));
  }
  if (!lines.length) return en ? 'No matching tasks in this chat.' : '当前会话没有可查询的任务。';
  if (ref==='*') lines.unshift(en ? 'Your recent tasks in this chat' : '你在本会话的最近任务');
  return lines.join('\n');
}
