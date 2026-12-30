import { useEffect, useRef } from 'react';
import { openListedThread } from '../../../lib/thread-return.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { imTaskLabel } from '@marina/contracts';
import { Button } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link } from '../../../lib/router.ts';
import type { ImActivity, ImBinding, ImTaskSummary } from '../../../lib/transport.ts';
import { useThreadDirectory } from '../../threads/shared/useThreadDirectory.ts';

function status(a:ImActivity,en:boolean) {
  const states = {
    queued:['待处理','Queued'], working:['处理中','Processing'], started:['已派发','Assigned'],
    replied:['已处理','Handled'], denied:['未授权','Denied'], stale:['已失效','Expired'],
    failed:['失败','Failed'], uncertain:['结果未知','Unconfirmed'], sent:['已送达','Delivered'], cancelled:['已取消','Cancelled'],
  };
  const actions = {
    run:['派活','Task'], status:['查询进度','Status'], approval:['审批','Approval'], question:['提问','Question'], help:['帮助','Help'],
    reply:['回执','Receipt'], failed:['任务异常','Task issue'], ready:['任务结束','Task ended'], rateLimited:['限额','Quota'],
  };
  return [actions[a.action][+en],states[a.state][+en]].join(' · ');
}

interface Props {
  rule: ImBinding;
  jobs: ImTaskSummary[];
  events: ImActivity[];
  busy: boolean;
  onRetry: (item: ImActivity) => void;
}

function titleOf(title: string, task: ImTaskSummary, name: string) {
  const prefix='[' + name + '] ';
  const suffix=' · ' + task.taskRef;
  const label=title.startsWith(prefix) ? title.slice(prefix.length) : title;
  return task.taskRef && label.endsWith(suffix) ? label.slice(0,-suffix.length) : label;
}

function time(at:number, en:boolean) {
  const date = new Date(at);
  const locale = en?'en-GB':'zh-CN';
  return <time dateTime={date.toISOString()} title={date.toLocaleString(locale)}>
    {date.toDateString()===new Date().toDateString() ?
      date.toLocaleTimeString(locale,{hour:'2-digit',minute:'2-digit'}) :
      date.toLocaleDateString(locale,{month:'numeric',day:'numeric'})}
  </time>;
}

export function BotActivity({rule,jobs,events,busy,onRetry}:Props) {
  const en=useLocale()==='en';
  const directory=useThreadDirectory(jobs.length>0);
  const root=useRef<HTMLDivElement>(null);
  const [last,remember]=useVisitState('lastBotRow','','settings.bots.'+rule.id);
  const returning=useRef(last);
  // 即使有新任务插到前面，回到原行。记录里只保留本次访问的行标识。
  useEffect(()=>{
    if (!returning.current || !root.current) return;
    const frame=requestAnimationFrame(()=>{
      const row=Array.from(root.current?.querySelectorAll<HTMLAnchorElement>('[data-bot-row]')??[])
        .find(a=>a.dataset.botRow===returning.current);
      returning.current='';
      remember('');
      if (!row || document.querySelector('dialog[open]')) return;
      const details=row.closest('details');
      if (details) details.open=true;
      row.focus({preventScroll:true});
      row.scrollIntoView({block:'center'});
    });
    return ()=>cancelAnimationFrame(frame);
  },[remember]);
  const link=(thread:string,key:string)=>({
    to:'/threads/'+encodeURIComponent(thread)+'?from=bots',
    'data-bot-row':key,
    onClick:(e:React.MouseEvent<HTMLAnchorElement>)=>{ if (openListedThread(e)) remember(key); },
  });
  const titles=new Map(directory.data?.threads.map(row=>[row.id,row.title]));
  const attention=events.filter(item=>item.canRetry).length;
  const tasks=new Set(jobs.map(job=>job.threadId));
  const row=(job:ImTaskSummary)=>{
    const label=titleOf(titles.get(job.threadId)??'',job,rule.name) || (en?'Bot task':'机器人任务');
    return <Link {...link(job.threadId,'job:'+job.threadId)} className="m-bot-task" key={job.threadId}
      title={label}>
      <span className="m-bot-task__title" dir="auto">{label}</span>
      <span className="m-bot-task__status" data-bot-state={job.state}>{imTaskLabel(job.state,en?'en':'zh')}</span>
      <span className="m-bot-task__metadata">{job.taskRef && <code data-bot-task-ref="" dir="ltr">{job.taskRef}</code>}
        {!!job.startedAt && time(job.startedAt,en)}</span>
    </Link>;
  };
  if (!events.length && !jobs.length) return null;
  return <div ref={root} className="m-bots__recent" data-bot-activity="">
    {jobs.length>0 && <>
      <b>{en?'Recent tasks':'最近任务'}</b>
      <div data-bot-tasks="">{jobs.slice(0,5).map(row)}
        {jobs.length>5 && <details className="m-bots__extra">
          <summary>{en?'Show more tasks':'其余任务'} ({jobs.length-5})</summary>
          {jobs.slice(5).map(row)}
        </details>}
      </div>
    </>}
    {!!events.length && <details className="m-bots__extra" data-bot-history="">
      <summary>{en?'Message history':'收发记录'}{attention>0 &&
        <span className="m-bots__attention">{en?attention+' to check':attention+' 条待核对'}</span>}</summary>
      {events.map(item=><div key={item.id} className="m-bots__line" data-bot-event={item.state}>
        {time(item.at,en)}
        <span>{item.direction==='in'?(en?'In':'收到'):(en?'Out':'发出')} · {status(item,en)}</span>
        {item.taskRef && <code dir="ltr">{item.taskRef}</code>}
        {item.threadId && !tasks.has(item.threadId) &&
          <Link {...link(item.threadId,'log:'+item.id)}>{en?'Open chat':'打开对话'}</Link>}
        {item.canRetry && <Button type="button" data-bot-retry="" size="sm" disabled={busy} onClick={()=>onRetry(item)}>{en?'Resend notice':'重发通知'}</Button>}
      </div>)}
      <p className="m-form__hint">{en?'Up to 40 entries. Completed deliveries are kept for 7 days. Chats are separate.':'最多显示 40 条。收发结束的记录保留 7 天，对话另行保存。'}</p>
    </details>}
  </div>;
}
