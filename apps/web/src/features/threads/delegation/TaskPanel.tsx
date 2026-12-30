import { useId, useLayoutEffect, useRef } from 'react';
import { Button } from '@marina/ui';
import { AgentMark, Icon } from '../../../app/shell/Icon.tsx';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link, useLocation } from '../../../lib/router.ts';
import { RelatedLog } from '../workspace/RelatedLog.tsx';
import type { DelegationMessage, DelegationTask, ThreadEvent, ThreadSummary } from '../../../lib/transport.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { driverName, effortName, modelName } from '../models/choice.ts';
import { useDebouncedCallback, useTransportCall, useTransportEvents } from '../shared/hooks.ts';
import { LinkedComposer } from './LinkedComposer.tsx';
import { LinkedTasks } from './LinkedTasks.tsx';
import { TaskControls } from './TaskControls.tsx';
import type { AssignmentOffer } from './assignment.ts';
import { TaskOffer } from './TaskOffer.tsx';
import { TaskReaderBar, type ChildWithChat } from './TaskReaderBar.tsx';
import { TaskMail } from './TaskMail.tsx';
import { blockedHints, canMessage, locateAttempt, peerTitle, states, type TaskTarget } from './tasks.ts';
import { StopFamily } from './StopFamily.tsx';
import type { Context } from './useTaskCommand.ts';
import { RaceEntry } from '../race/RaceEntry.tsx';
import './TaskPanel.css';

function TaskModel({ task, en }: { task: DelegationTask; en: boolean }) {
  const model = task.model && modelName(task.model);
  const name = task.driverId === 'claude' && model?.startsWith('Claude ') ? model
    : [driverName(task.driverId, en), model].filter(Boolean).join(' · ');
  return <span data-task-model={task.model ?? ''} data-task-effort={task.effort ?? ''}>
    <bdi>{name}</bdi>
    {task.effort && (en ? ' · Effort ' : ' · 强度 ') + effortName(task.effort, en, task.driverId)}
  </span>;
}

function Task({ thread, task, messages, context, expanded, toggle, editable, linked, chooseCurrent, reader, focus }: {
  reader: boolean; focus?: () => void;
  thread: ThreadSummary; task: DelegationTask; messages: DelegationMessage[]; context: Context; expanded: boolean;
  toggle: () => void; editable: boolean; linked: boolean; chooseCurrent: () => void;
}) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const content = useId();
  const summary = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!linked || !expanded) return;
    const node = summary.current;
    node?.focus({ preventScroll: true });
    node?.scrollIntoView({ behavior: 'instant', block: 'start' });
  }, [linked, expanded]);
  const parent = task.parentThreadId !== context.threadId;
  const recipient = peerTitle(thread, task);
  const other = parent ? task.parentThreadId : task.childThreadId;
  const last = task.attempts.at(-1);
  const when = (ms: number) => new Date(ms).toLocaleString(en ? 'en' : 'zh-CN');
  const checkpoint = task.waitingForCheckpoint === true;
  const link = parent ? (en ? 'Back to parent chat' : '返回主对话')
    : (en ? 'Open child separately' : '单独打开子对话');
  const status = task.waitingForInstall ? (en ? 'Setup pending' : '待启动') : checkpoint ? (en ? 'Save pending' : '待补存') : states[task.state][en ? 1 : 0];
  return <article className="m-task" data-task={task.taskId} data-state={task.state} data-parent={parent} data-expanded={expanded}>
    {reader ? <>
      <div className="m-task-peer">
        <strong dir="auto" title={recipient}>{!parent && task.taskNumber && '#' + task.taskNumber + ' · '}{recipient || (en ? 'Parent chat' : '主对话')}</strong>
        <span role="status" className="m-task__state">{parent && (en ? 'Task · ' : '子任务 · ')}{status}</span>
      </div>
      <div className="m-task__info">
        {parent && <span>{en ? 'Assigned to' : '受派方'}</span>}
        <AgentMark id={task.driverId} size={14} /><TaskModel task={task} en={en} />
        {last && <span>{en ? 'Attempt ' + last.n : '第 ' + last.n + ' 次'}</span>}
      </div>
    </> : <button type="button" ref={summary} className="m-task__summary" aria-expanded={expanded} aria-controls={content} onClick={toggle}>
      <span className="m-task__line">
        <strong dir="auto">{task.taskNumber && '#' + task.taskNumber + ' · '}{task.title}</strong>
        <span className="m-task__state" role="status">{status}</span>
        <Icon name="down" size={14} />
      </span>
      <span className="m-task__info">
        <AgentMark id={task.driverId} size={14} />
        <TaskModel task={task} en={en} />
        {last && <span>{en ? 'Attempt ' + last.n : '第 ' + last.n + ' 次'}</span>}
      </span>
    </button>}
    <div className="m-task__content" id={content} hidden={!expanded}>
      {expanded && <>
        {task.waitingForInstall ? <p className="m-task-hint" data-task-install-pending="">
          {parent ? (en ? 'Continue this task from the parent chat after setup is approved on the host.'
            : '主机核准安装后，请在主对话中继续任务。')
            : client.session && !task.installReady ? (en ? 'Check setup on the host, then refresh the task list.'
              : '请在主机上核对安装命令，再刷新任务列表。')
            : (en ? 'Task saved. The agent has not started yet.' : '任务已保留，智能体尚未启动。')}
        </p> : checkpoint ? <p className="m-task-hint" data-task-save-pending="">
          {en ? 'The turn ended. Its result will return to the parent after the checkpoint is saved.'
            : '本轮已结束，补存检查点后会把结果送回主对话。'}
        </p> : task.reason && <p className="m-task-hint" dir="auto">{task.reason}</p>}
        {task.state === 'completed' && !task.result && <p className="m-task-hint" data-task-empty-result="">
          {en ? 'Completed without a text excerpt.' : '任务已完成，没有可展示的文字摘要。'}
        </p>}
        <div className="m-task-actions">
          <span className="m-task-hint">{task.worktree === 'new' ? (en ? 'Separate worktree' : '独立工作树')
            : task.worktree === 'parent' ? (en ? 'Parent directory' : '主对话目录')
            : thread.projectId ? (en ? 'Project root' : '项目根目录') : (en ? 'Shared directory' : '共用目录')}</span>
          {focus && <button type="button" data-task-focus="" className="m-action-link" onClick={focus}>
            {en ? 'Focus chat' : '专注查看'}
          </button>}
          {other && <Link to={'/threads/' + encodeURIComponent(other)} data-task-chat="">
            {link}<Icon name="right" size={14} />
          </Link>}
        </div>
        {other && (parent || !task.waitingForInstall) && client.supports('thread.history') && <div className="m-task-log">
          <h4>{parent ? (en ? 'Parent conversation' : '主对话消息') : (en ? 'Child conversation' : '子对话消息')}</h4>
          <RelatedLog key={other} id={other} label={recipient ?? (parent ? (en ? 'Parent chat' : '主对话') : task.title)} source={thread}
            retrySave={!parent && checkpoint && editable ? { blocked: context.stale, reload: context.reload } : undefined}
            quote={!parent && editable && client.supports('thread.send') ? 'child' : undefined} />
        </div>}
        <TaskMail recipient={recipient} key={task.attempts.at(-1)?.id} task={task} messages={messages} context={context}
          writable={editable && client.supports('delegation.message')} />
        {task.result && <details className="m-task-result" open={linked || parent || !other || !client.supports('thread.history')}>
          <summary>{en ? 'Result sent to parent' : '回传给主对话的结果'}</summary>
          <pre data-task-result="" dir="auto">{task.result}</pre>
        </details>}
        {!parent && !checkpoint && editable && client.supports('delegation.control') &&
          <TaskControls task={task} context={context} onRetry={chooseCurrent} />}
        <details className="m-task__attempts">
          <summary>{en ? 'Attempt history' : '尝试记录'} · {task.attempts.length}</summary>
          <small>{en ? 'Original assignment' : '委派时的配置'}</small>
          <code data-task-config="">{[task.driverId, task.model, task.effort].filter(Boolean).join(' · ')}</code>
          <small>{en ? 'Task ID' : '任务编号'}</small><code>{task.taskId}</code>
          {task.attempts.map(a => <div key={a.id} data-attempt={a.id}>
            <b>#{a.n} · {states[a.unproven ? 'unknown' : a.state][en ? 1 : 0]}</b>
            <code>{a.id}</code>
            {a.startedAt !== null && <small>{en ? 'Started ' : '开始 '}{when(a.startedAt)}</small>}
            {a.endedAt !== null && <small>{en ? 'Ended ' : '结束 '}{when(a.endedAt)}</small>}
          </div>)}
        </details>
      </>}
    </div>
  </article>;
}

export function TaskPanel({ thread, events, inline }: { inline: boolean; thread: ThreadSummary; events: readonly ThreadEvent[] }) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const online = useTransportStatus() === 'online';
  const threadId = thread.id;
  const requestedChild = useLocation().query.get('child');
  const scope = 'tasks.' + threadId;
  const [reader, read] = useVisitState<'auto' | 'list' | 'focus'>('reader', 'auto', scope);
  const [active, select] = useVisitState<string | null>('active', null, scope);
  const [target, setTarget] = useVisitState<TaskTarget | null>('target', null, scope);
  const [racing, race] = useVisitState('race', false, scope);
  const [proposal, propose] = useVisitState<AssignmentOffer | null>('proposal', null, scope, 'thread');
  const [creating, create] = useVisitState('creating', false, scope);
  const list = useTransportCall('delegation.list', { threadId }, [thread.environmentId, threadId, client.session?.id]);
  const refresh = useDebouncedCallback(list.reload, 100);
  useTransportEvents(e => {
    if (e.type !== 'thread.event' || e.threadId !== threadId) return;
    const item = e.payload;
    if ((item.type === 'background.started' && item.delegation) ||
        (item.type === 'notice' && (item.completedTask || item.message.startsWith('[Ruddan]')))) refresh();
  });
  const parent = list.data?.parent;
  const children = [...(list.data?.tasks ?? [])].sort((a, b) => b.createdAt - a.createdAt);
  const allowed = client.supports('delegation.create');
  const blocked = list.data?.createBlocked ?? (thread.isArchived ? 'archived'
    : thread.workspace === 'worktree' && thread.branch === null ? 'workspace'
    : parent && !canMessage(parent.state) ? 'ancestor' : null);
  const editable = blocked !== 'archived' && blocked !== 'workspace' && blocked !== 'im' && blocked !== 'trigger';
  const canCreate = allowed && !blocked;
  const context = { threadId, reload: refresh, stale: !!list.error || list.refreshing, canCreate,
    canResume: allowed && (!blocked || blocked === 'capacity') };
  const links = list.data?.links;
  const empty = !children.length && !parent && !links?.length;
  const match = target && locateAttempt(children, target);
  const linked = target && !match && links?.find(row => row.state === 'completed' &&
    row.taskId === target.taskId && row.attemptId === target.attemptId);
  const past = target && !match?.current && !linked;
  const showForm = canCreate && !target && (creating || (empty && !requestedChild));
  const requested = requestedChild && children.find(t => t.childThreadId === requestedChild);
  const selected = target ? (match?.current ? target.taskId : '') : active ??
    (requestedChild ? requested ? requested.taskId : '' : (parent ?? children[0])?.taskId);
  // 仅在初次到达时默认选择一项。后续的新任务或排序变化不应收起当前结果和草稿。
  useLayoutEffect(() => {
    if (!target && active === null && selected) select(selected);
  }, [target, active, selected, select]);
  const choose = (id: string) => { setTarget(null); select(id); };
  const peer = parent?.taskId === selected ? parent : children.find(t => t.taskId === selected);
  const direct = requested || (parent && selected === parent.taskId && !requestedChild);
  const readable = inline && client.supports('thread.history');
  const focused = readable && !target && !showForm && !racing && peer?.childThreadId &&
    (reader === 'focus' || (reader === 'auto' && !!direct)) ? peer : null;
  const card = (t: DelegationTask) => <Task key={t.taskId} thread={thread} task={t} context={context} editable={editable}
    reader={!!focused} focus={readable && t.childThreadId && !focused && !target ? () => read('focus') : undefined}
    linked={!showForm && !!(target || requested) && selected === t.taskId} chooseCurrent={() => choose(t.taskId)}
    expanded={selected === t.taskId} toggle={() => choose(selected === t.taskId ? '' : t.taskId)}
    messages={list.data?.messages.filter(m => m.taskId === t.taskId) ?? []} />;
  const compare = !thread.sideOf && !thread.delegatedFrom && client.session?.kind !== 'guest' &&
    client.supports('race.list') && client.supports('race.compare') && blocked !== 'im' && blocked !== 'trigger';
  if (focused) {
    // 只在同一主对话的实际子线程间切换。导航用线程标识，留言仍绑定任务和本次尝试。
    const siblings = focused === parent ? [] : children.filter((t): t is ChildWithChat =>
      !!t.childThreadId && t.parentThreadId === threadId)
      .sort((a,b) => (a.taskNumber ?? 0) - (b.taskNumber ?? 0) || a.createdAt - b.createdAt || a.taskId.localeCompare(b.taskId));
    return <div className="m-tasks m-task-reader" data-task-reader="">
      <TaskReaderBar task={focused} siblings={siblings} all={() => read('list')}
        refresh={list.reload} stale={!online || list.loading || list.refreshing} />
      {!online && <p role="status">{en ? 'Offline. Changes are paused.' : '当前离线，暂时不能提交操作。'}</p>}
      {list.error && <p role="alert">{en ? 'Could not refresh tasks.' : '任务刷新失败，请重试。'}</p>}
      {card(focused)}
    </div>;
  }
  return <div className="m-tasks">
    {compare && <RaceEntry thread={thread} active={racing} change={race}
      openTask={id => { create(false); choose(id); race(false); }} reload={list.reload} />}
    {(!compare || !racing) && <>
    <div className="m-task-actions">
      <span className="m-task-hint" title={thread.environmentName}>
        {thread.delegatedFrom ? (en ? 'Child' : '子对话') : thread.sideOf ? (en ? 'Side chat' : '侧边聊天') : (en ? 'Parent' : '主对话')} · <bdi>{thread.title}</bdi> · {thread.environmentName}{!allowed && (en ? ' · Read only' : ' · 只读')}
      </span>
      <Button size="sm" variant="ghost" type="button" data-task-refresh="" onClick={list.reload}
        disabled={!online || list.loading || list.refreshing}>{en ? 'Refresh' : '刷新'}</Button>
    </div>
    {!online && <p role="status">{en ? 'Offline. Changes are paused.' : '当前离线，暂时不能提交操作。'}</p>}
    {list.error && <p role="alert">{en ? 'Could not load tasks. Refresh to try again.' : '任务加载失败，请刷新重试。'}</p>}
    {list.loading && <p role="status">{en ? 'Loading…' : '正在加载…'}</p>}
    {list.data && <>
      {requestedChild && !requested && !target && <p role="alert">{en ? 'This child chat is unavailable.' : '在这段主对话中找不到这个子对话。'}</p>}
      {allowed && blocked && <p className="m-task-hint" data-task-blocked={blocked} role="status">
        {blockedHints[blocked]?.[en ? 1 : 0] ?? (en ? 'New tasks unavailable.' : '暂时不能新建委派任务。')}
      </p>}
      {past && <section role="status" className="m-task-history" data-task-history="">
        {match ? <>
          <strong dir="auto">{match.task.title}</strong>
          <TaskModel task={match.task} en={en} />
          <p>{en ? 'Attempt ' + match.attempt.n : '第 ' + match.attempt.n + ' 次尝试'} · {states[match.attempt.state][en ? 1 : 0]}</p>
          <p>{en ? 'This task has a newer attempt. Review it before acting.' : '这条记录之后已重新尝试，请先核对当前进度。'}</p>
          <Button size="sm" type="button" data-task-current="" onClick={() => {
            const latest = match.task.attempts.at(-1);
            if (latest) setTarget({ taskId: match.task.taskId, attemptId: latest.id });
          }}>
            {en ? 'View current attempt' : '查看当前尝试'}
          </Button>
        </> : <>
          <p>{allowed ? (en ? 'This attempt is no longer in this chat.' : '在当前对话中找不到这次尝试。')
            : (en ? 'This attempt is unavailable on this device.' : '当前设备无法查看这次尝试。')}</p>
          <Button size="sm" type="button" onClick={() => choose('')}>{en ? 'View tasks' : '查看任务列表'}</Button>
        </>}
      </section>}
      {!empty && canCreate && <Button type="button" variant="secondary" data-task-new="" aria-expanded={showForm}
        onClick={() => { setTarget(null); create(!showForm); }}>
        <Icon name={showForm ? 'minus' : 'plus'} size={15} />
        {showForm ? (en ? 'Collapse draft' : '收起草稿') : (en ? 'Delegate a task' : '委派新任务')}
      </Button>}
      {!past && editable && client.supports('thread.stop') && client.supports('delegation.control') &&
        <StopFamily context={context} thread={thread} tasks={children} links={links} />}
      {showForm && proposal && <TaskOffer thread={thread} offer={proposal} done={() => propose(null)} />}
      {showForm && !proposal && <LinkedComposer events={events} links={links} context={context} thread={thread} keep={() => create(true)}
        created={id => { select(id); create(false); }} />}
      {!showForm && empty && !target && !(allowed && blocked) && <p className="m-task-hint">{en ? 'No tasks in this chat.' : '当前对话还没有协作任务。'}</p>}
      {!!links?.length && <LinkedTasks context={context} links={links} selected={linked ? linked.id : undefined} />}
      {parent && <section className="m-tasks__group"><h3>{en ? 'Parent chat' : '来自主对话'}</h3>{card(parent)}</section>}
      {!!children.length && <section className="m-tasks__group">
        <h3>{en ? 'Child chats' : '已委派的子对话'} · {children.length}</h3>
        {children.map(card)}
      </section>}
    </>}
    </>}
  </div>;
}
