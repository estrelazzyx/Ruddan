import { canPlanInMode, type CommandErrorCode, type ThreadSummary, type ThreadWork } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { KernelCommand } from '../validate.ts';
import type { Core, Sink } from './core.ts';

type Send = Extract<KernelCommand, { type: 'thread.send' }>;
type Failure = { code: CommandErrorCode; message: string };
type Row = { goal: string | null; plan_id: string | null; plan_seq: number | null; ready: number; plan_body: string | null; exit_request: string | null };

function row(db: Db, id: string) {
  return db.raw.prepare('SELECT * FROM thread_work WHERE thread=?').get(id) as Row | undefined;
}

export function readWork(db: Db, id: string): ThreadWork | undefined {
  const item = row(db, id);
  if (!item || !item.goal && !item.plan_id) return;
  return {
    ...(item.goal ? { goal: JSON.parse(item.goal) as ThreadWork['goal'] } : {}),
    ...(item.plan_id ? { plan: { id: item.plan_id,
      state: item.ready === 1 && item.plan_body ? 'ready' : item.ready === 0 ? 'writing' : 'clarify',
      ...(item.ready === 1 && item.plan_body ? { body: item.plan_body } : {}),
    } } : {}),
  };
}

const conflict = (message: string): Failure => ({ code: 'conflict', message });

export function changeGoal(core: Core, thread: ThreadSummary, action: Extract<KernelCommand, {type:'thread.goal'}>, sink: Sink) {
  const db = core.store.db;
  const current = readWork(db, thread.id)?.goal;
  if (!current || current.version !== action.expectedVersion) return conflict('目标已更新，请重新核对。');
  if (thread.isArchived) return conflict('对话已归档。');
  const next = { pause:'paused', resume:'active', finish:'completed', clear:null } as const;
  const labels = { pause:'已暂停目标', resume:'已恢复目标', finish:'目标已完成', clear:'已移除目标' };
  const state = next[action.action];
  if (state === current.state || action.action === 'pause' && current.state !== 'active') {
    return conflict('目标状态已改变。');
  }
  db.raw.prepare('UPDATE thread_work SET goal=? WHERE thread=?').run(state ?
    JSON.stringify({text:current.text, version:action.commandId, state}) : null, thread.id);
  sink.add(thread.id, {type:'notice',message:labels[action.action]});
}

export function writingPlan(db: Db, id: string) {
  return !!db.raw.prepare('SELECT 1 FROM thread_work WHERE thread=? AND plan_id IS NOT NULL AND ready=0').get(id);
}

/** 只读取当前计划生成期间的助手正文。不给工具输出、其他线程和未确认回合执行入口。 */
function planText(db: Db, id: string, since: number, explicit: boolean) {
  const parts = db.raw.prepare(`SELECT substr(json_extract(payload,'$.text'),1,32769) AS part
    FROM events WHERE stream_id=? AND seq>? AND json_extract(payload,'$.type')='text.delta'
    AND (? = 0 OR json_extract(payload,'$.plan') = 1) ORDER BY seq`).iterate(id,since,explicit ? 1 : 0);
  let text = '';
  for (const part of parts) {
    text += (explicit && text ? '\n\n' : '') + String(part.part);
    if (text.length > 32768) return null;
  }
  return text.trim() || null;
}

// Claude 获得 ExitPlanMode 许可后会在原回合继续执行，不应再出现第二次执行入口。
export function markPlanExit(db: Db, threadId: string, requestId: string) {
  db.raw.prepare('UPDATE thread_work SET exit_request=? WHERE thread=? AND ready=0 AND plan_id IS NOT NULL')
    .run(requestId,threadId);
}

export function acceptPlanExit(db: Db, threadId: string, requestId: string) {
  db.raw.prepare('UPDATE thread_work SET plan_id=NULL,plan_seq=NULL,exit_request=NULL WHERE thread=? AND ready=0 AND exit_request=?')
    .run(threadId,requestId);
}

export function endPlan(db: Db, id: string, completed: boolean, explicit: boolean) {
  const item = row(db,id);
  if (!item?.plan_id || item.ready) return false;
  const body = completed && !item.exit_request && item.plan_seq !== null && planText(db,id,item.plan_seq,explicit);
  // 固定当时可见的正文，后到的增量不进入已确认的计划。
  if (body) db.raw.prepare('UPDATE thread_work SET ready=1,plan_body=?,exit_request=NULL WHERE thread=?').run(body,id);
  // 没有明确的方案或已拒绝原生执行时保留计划模式，只能补充需求，不允许把追问当方案执行。
  else if (completed) db.raw.prepare('UPDATE thread_work SET ready=2,exit_request=NULL,plan_body=NULL WHERE thread=?').run(id);
  else db.raw.prepare('UPDATE thread_work SET plan_id=NULL,plan_seq=NULL,exit_request=NULL,plan_body=NULL WHERE thread=?').run(id);
  return true;
}

/** 在消息校验之后、事务提交之前处理工作方式。任何拒绝都发生在写入之前。 */
export function prepareWork(core: Core, thread: Pick<ThreadSummary,'id'|'driverId'|'mode'|'status'|'pendingFollowUps'|'lastSeq'>,
  command: Send, direct: boolean, fresh: boolean, prompt: string):
  {error:Failure} | {prompt:string; usesGoal:boolean; commit?:()=>void} {
  const id=thread.id;
  const db=core.store.db;
  const current=readWork(db,id);
  const {workMode,approvedPlan}=command;
  let goal=current?.goal;
  if (workMode || approvedPlan || current?.plan) {
    if (!direct || command.followUp || thread.pendingFollowUps || core.hasBackground(id)) {
      return {error:conflict('请等待当前任务和排队消息结束。')};
    }
    if (core.capabilities(thread.driverId)?.output!=='structured') {
      return {error:{code:'unsupported',message:'终端会话不支持对话工作方式。'}};
    }
  }
  if (workMode==='plan') {
    if (!core.capabilities(thread.driverId)?.supportsPlan) {
      return {error:{code:'unsupported',message:'当前智能体没有原生计划模式，请更换支持的程序。'}};
    }
    if (!canPlanInMode(core.capabilities(thread.driverId),thread.mode)) {
      return {error:conflict('此智能体的计划需要人工审批，请先将完全访问切回监督模式。')};
    }
  }
  if (approvedPlan) {
    const state=row(db,id);
    if (state?.plan_id!==approvedPlan || state.ready!==1 || state.plan_seq===null || fresh) {
      return {error:conflict('计划已变化或还未完成，请先查看最新内容。')};
    }
    const text=state.plan_body;
    if (!text) return {error:conflict('找不到可核对的计划正文，请重新生成。')};
    prompt='[User-approved plan for this turn. Keep the current permission limits.]\n'+text+'\n[/Plan]\n\n'+prompt;
  } else if (current?.plan && !workMode && !fresh && thread.status!=='failed') {
    return {error:conflict('请先确认执行计划、继续修改，或明确切回对话模式。')};
  }
  if (workMode==='goal') {
    if (command.text.trim().length>4096) return {error:{code:'invalid_params',message:'目标请控制在 4096 个字符以内。'}};
    goal={version:command.commandId,state:'active',text:command.text.trim()};
  } else if (fresh && goal) {
    // 使用“空白会话”时不得注入上一个身份的目标。
    goal=undefined;
  }
  const usesGoal=goal?.state==='active' && command.followUp!=='steer';
  if (goal && usesGoal) {
    const aim=workMode==='goal'?'The user message below sets the goal for this conversation.': 'Current user goal:\n'+goal.text;
    prompt='[Conversation goal]\n'+aim+'\nWork toward it, verify progress, note what remains and stop at blockers. '+
      'Keep the original permissions. Do not grant approval on the user’s behalf.\n[/Conversation goal]\n\n'+prompt;
  }
  const plan=workMode==='plan';
  if (goal===current?.goal && !plan && !current?.plan) return {prompt,usesGoal};
  const commit = () => {
    db.raw.prepare(`INSERT INTO thread_work(thread,goal,plan_id,plan_seq,ready) VALUES(?,?,?,?,0)
      ON CONFLICT(thread) DO UPDATE SET goal=excluded.goal,plan_id=excluded.plan_id,plan_seq=excluded.plan_seq,ready=0,plan_body=NULL,exit_request=NULL`)
      .run(id,goal?JSON.stringify(goal):null,plan?command.commandId:null,plan?thread.lastSeq:null);
  };
  return {prompt,usesGoal,commit};
}
