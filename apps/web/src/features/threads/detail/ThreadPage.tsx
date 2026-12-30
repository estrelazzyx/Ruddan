import { canRemove, confirmedCleanup, worktreeSize } from '../../git/cleanup.ts';
import { awaitingProvider, providerWait } from '@marina/contracts';
import { instanceMessages as profileMessages } from '../../settings/instance-messages.ts';
import { worktreeMessages } from '../../git/messages.ts';
import { ThreadIssues } from '../shared/Issues.tsx';
import { useSaveConversation } from '../../offline/Offline.tsx';
/**
 * 线程详情：页头（状态、运行模式、运行位置、操作）、活动区、输入框。
 * 宽屏在右侧切换详情和终端，窄屏使用可收起的面板。
 *
 * 相对路径 import 一律带扩展名。
 */
import { Suspense, lazy, useContext, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { driverName } from '../models/choice.ts';
import { Badge, Button, Dialog, EmptyState, Sheet, useToast } from '@marina/ui';
import { useLocale, useT } from '../../../lib/i18n/index.ts';
import { useInboxEnvironments } from '../../inbox/InboxEnvironments.tsx';
import { backToList } from '../../../lib/thread-return.ts';
import { canManageTriggers } from '../../settings/triggers/available.ts';
import { canManageBots } from '../../settings/bots/available.ts';
import { DetailEnvironment, Link, useRoute } from '../../../lib/router.ts';
import { useTransport } from '../../../app/transport.tsx';
import { ChatRoles } from '../workspace/ChatRoles.tsx';
import { PanelInbox } from '../workspace/PanelInbox.ts';
import { PanelContent, WorkspaceRail, toolList, useWorkspacePanel } from '../workspace/WorkspaceRail.tsx';
import type {
  DelegationLink,
  DelegationTask,
  InboxEntry,
  InboxResolution,
  InboxResponse,
  PermissionMode,
  WorktreeInfo,
} from '../../../lib/transport.ts';
import { ThreadStatusBadge } from '../shared/components.tsx';
import { toTransportError, useDebouncedCallback, usePhoneLayout, useThreadFeed, useTransportCall, useTransportEvents } from '../shared/hooks.ts';
import { ArchiveIcon, BackIcon, PinIcon, RetryIcon, SnoozeIcon, StopIcon } from '../shared/icons.tsx';
import { WaitInfo, WaitPanel } from './ThreadWait.tsx';
import { sharedMessages } from '../shared/messages.ts';
import { latestContextUsed, reportedClaudeModel } from './blocks.ts';
import { Composer } from './Composer.tsx';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { readDeviceSettings } from '../../../lib/deviceSettings.ts';
import { newClientId } from '../shared/format.ts';
import { useDesktopTools } from '../../../app/shell/dock-layout.ts';
import { resolveRequest } from './composer-drafts.ts';
import { detailMessages } from './messages.ts';
import { Transcript } from './Transcript.tsx';
import { Icon, ProjectMark } from '../../../app/shell/Icon.tsx';
import { ThreadInspector, useInspector } from './ThreadInspector.tsx';
import { registerWorkspace } from '../workspace/quick-actions.ts';
import { TaskSheet, useTaskSheet } from '../delegation/TaskSheet.tsx';
import './ThreadPage.css';
import './ChatLayout.css';

// 终端仿真库体积大，只有真的打开终端时才下载。
const TerminalDock = lazy(() => import('./TerminalDock.tsx'));
const UserTerminal = lazy(() => import('./UserTerminal.tsx').then(module => ({ default: module.UserTerminal })));
const TerminalView = lazy(() => import('./TerminalView.tsx').then((module) => ({ default: module.TerminalView })));

const RollbackSheet = lazy(() => import('./RollbackSheet.tsx'));

type ConfirmState = { kind: 'archive'; tree: WorktreeInfo } | {
  kind: 'stop'; threadId: string; tasks: DelegationTask[]; links: DelegationLink[];
  Dialog: typeof import('../delegation/StopDialog.tsx')['StopDialog'];
} | null;

export default function ThreadPage(): JSX.Element {
  const t = useT();
  const locale = useLocale();
  const narrow = usePhoneLayout();
  const panel = useInspector();
  const desktop = useDesktopTools();
  const en = locale === 'en';
  const { toast } = useToast();
  const transport = useTransport();
  const canListTasks = transport.kind === 'live' && transport.session?.kind !== 'guest' && transport.supports('delegation.list');
  const canSend = transport.kind !== 'live' || transport.supports('thread.send');
  const canManage = transport.kind !== 'live' || transport.supports('thread.archive');
  const { params, query } = useRoute();
  const linked = useContext(DetailEnvironment);
  const environments = useInboxEnvironments();
  const rootId = environments?.directory.rootId;
  const fromBoard = !linked && query.get('from') === 'board';
  const fromBots = !linked && query.get('from') === 'bots' && canManageBots(transport);
  const fromTriggers = !linked && query.get('from') === 'triggers' && canManageTriggers(transport);
  const returnLink = {
    to: fromBoard ? '/threads?view=board' : fromBots ? '/settings?panel=bots' : fromTriggers ? '/settings?panel=triggers' : '/threads',
    onClick: fromBoard || fromBots || fromTriggers ? backToList : undefined,
  };
  const back = fromBoard ? (en ? 'Back to board' : '返回看板') :
    fromTriggers ? (en ? 'Back to scheduled tasks' : '返回定时任务') :
    fromBots ? (en ? 'Back to chat bots' : '返回聊天机器人') :
    linked ? (en ? 'Back to this environment’s inbox' : '返回此环境待办') : t(detailMessages, 'back');
  const threadId = params.threadId ?? '';
  const tasks = useTaskSheet(threadId);

  const summary = useTransportCall('thread.get', { threadId }, [threadId]);
  const feed = useThreadFeed(threadId, summary.data?.thread.lastSeq);
  useSaveConversation(summary.data?.thread, feed.events, feed.sync === 'live' && !feed.loading && !feed.error);
  const reloadSummary = useDebouncedCallback(summary.reload, 200);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [checkingStop, setCheckingStop] = useState(false);
  const stopVisit = useRef(0);
  useEffect(() => {
    setCheckingStop(false);
    setConfirm(old => old?.kind === 'stop' ? null : old);
    return () => { stopVisit.current++; };
  }, [threadId, transport, transport.session?.id, canListTasks]);
  useTransportEvents((event) => {
    // 核对列表、加载弹窗和确认期间都不能沿用上一轮的名单。
    const change = event.type === 'thread.event' && event.threadId === threadId ? event.payload : null;
    if ((event.type === 'connection.health' && event.state !== 'online') ||
        change?.type === 'turn.started' || change?.type === 'turn.end' ||
        change?.type === 'background.started' || change?.type === 'background.ended' ||
        (change?.type === 'notice' && change.message.startsWith('[Ruddan]'))) {
      stopVisit.current++;
      if (checkingStop) setCheckingStop(false);
      if (confirm?.kind === 'stop') setConfirm(null);
    }
    if ((event.type === 'thread.changed' ||
        (event.type === 'thread.event' && (event.payload.type === 'background.started' || event.payload.type === 'background.ended'))) &&
        event.threadId === threadId) reloadSummary();
  });

  // 这个线程的待办（包含稍后处理，已答复的从历史恢复）。
  const inbox = useTransportCall('inbox.list', { includeSnoozed: true }, [threadId]);
  useTransportEvents((event) => {
    if (event.type === 'inbox.changed') inbox.reload();
  });

  const workspace = useWorkspacePanel(transport, threadId);
  const { terminalButton } = workspace;
  const [, selectSide] = useVisitState<string | null>('side', null, threadId);
  const setTerminal: typeof workspace.open = (next, value) => {
    if (next === 'tasks') {
      panel.close();
      tasks.show();
      return;
    }
    if (canListTasks && tasks.open) tasks.close();
    workspace.open(next, value);
  };
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [waitPanel, setWaitPanel] = useState<{ id: string; seq: number } | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const dismiss = (event: Event) => {
      if (menu.current?.open && !menu.current.contains(event.target as Node)) menu.current.open = false;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && menu.current?.open) {
        menu.current.open = false;
        menu.current.querySelector('summary')?.focus();
      }
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  const thread = summary.data?.thread ?? null;
  const items = useMemo(() => (inbox.data?.items ?? []).filter((item) => item.threadId === threadId), [inbox.data, threadId]);
  const pendingApproval = items.find((item) => item.kind === 'approval') ?? null;
  const pendingQuestion = items.find((item) => item.kind === 'question') ?? null;
  const resolved = useMemo(() => {
    const map = new Map<string, InboxResolution>();
    for (const event of feed.events) {
      if (event.payload.type !== 'inbox.resolved' || !event.payload.requestId) continue;
      map.set(event.payload.requestId, { ...event.payload.resolution, decidedBy: event.payload.by ?? '', decidedAt: event.at });
    }
    return map;
  }, [feed.events]);

  const reported = useMemo(() => thread?.driverId === 'claude' ? reportedClaudeModel(feed.events,threadId) : undefined,
    [thread?.driverId, feed.events, threadId]);
  const contextPct = useMemo(() => latestContextUsed(feed.events, threadId), [feed.events, threadId]);
  const running = thread?.status === 'running';
  const canWithdraw = awaitingProvider(thread);
  const waiting = providerWait(thread?.statusReason);
  const canRepeatLast = useMemo(() => {
    let failed = false;
    for (let index = feed.events.length - 1; index >= 0; index -= 1) {
      const payload = feed.events[index]?.payload;
      if (payload?.type === 'checkpoint.reverted' || payload?.type === 'thread.providerChanged') return false;
      if (payload?.type === 'turn.end') {
        if (failed || payload.reason === 'completed') return false;
        failed = true;
      }
      if (payload?.type === 'user.message') {
        return failed && !payload.approvedPlan && !payload.usesGoal && payload.workMode !== 'plan' &&
          !payload.transferred && !payload.attachments?.length && !payload.mentions?.length;
      }
    }
    return false;
  }, [feed.events]);
  const removed = thread?.workspace === 'worktree' && thread.branch === null;
  const interruptedRestore = thread?.statusReason === 'checkpoint:interrupted';
  const canWait = transport.kind === 'live' && transport.session?.kind !== 'guest' && transport.supports('thread.wait');
  const offerWait = canWait && thread && !removed && !interruptedRestore && !thread.isArchived && !thread.waitingFor &&
    !thread.pendingFollowUps && thread.provider.capabilities.output !== 'terminal' && summary.data?.pr?.state !== 'open' &&
    ['idle', 'ready', 'readyUnverified'].includes(thread.status);
  const canRetry = !removed && !interruptedRestore && Boolean(thread) && !running && thread?.status !== 'waiting' &&
    thread?.statusReason !== 'checkpoint-failed' && canRepeatLast;
  const reviewable = !removed && Boolean(thread);
  const worktree = confirm?.kind === 'archive' && confirm.tree.threadId === threadId ? confirm.tree : null;
  const mayClean = canRemove(worktree) && transport.supports('git.cleanupWorktree');
  const policy = transport.supports('git.cleanupWorktree') ? worktree?.archiveCleanup : undefined;

  const fail = (title: string, error: unknown): void => {
    toast({ title, description: toTransportError(error).message, tone: 'danger' });
  };

  const resolve = async (item: InboxEntry, response: InboxResponse): Promise<void> => {
    setBusyItemId(item.id);
    try {
      await resolveRequest(transport, item, response);
    } catch (error) {
      fail(toTransportError(error).message, error);
    } finally {
      setBusyItemId(null);
    }
  };

  const stop = async (): Promise<void> => {
    if (checkingStop) return;
    const visit = ++stopVisit.current;
    setCheckingStop(true);
    try {
      if (!linked && !canWithdraw && canListTasks && environments?.hosts.length && transport.supports('delegation.link')) {
        try {
          const list = await transport.call('delegation.list', { threadId });
          if (visit !== stopVisit.current) return;
          if (list.links?.some(l => l.state === 'unverified')) {
            const { StopDialog } = await import('../delegation/StopDialog.tsx');
            if (visit === stopVisit.current) setConfirm({ kind: 'stop', threadId, tasks: list.tasks, links: list.links, Dialog: StopDialog });
            return;
          }
        } catch {
          if (visit !== stopVisit.current) return;
          toast({ title: en ? 'Could not check the stop scope. Try again.' : '未能核对停止范围，请重试。', tone: 'danger' });
          return;
        }
      }
      const result = await transport.call('thread.stop', { threadId });
      if (!result.accepted) toast({ title: t(detailMessages, 'stopNothing') });
    } catch (error) {
      fail(toTransportError(error).message, error);
    } finally {
      if (visit === stopVisit.current) setCheckingStop(false);
    }
  };

  const retry = async (): Promise<void> => {
    menu.current?.removeAttribute('open');
    try {
      await transport.call('thread.retry', { threadId });
    } catch (error) {
      fail(toTransportError(error).message, error);
    }
  };

  const setMode = async (mode: PermissionMode): Promise<void> => {
    try {
      // 运行中切换即时生效（FR-PRM-08）；从宽到严由服务端立刻拦住后续动作。
      const result = await transport.call('thread.setMode', { threadId, mode });
      if (result.warning) toast({ title: result.warning, tone: 'warning' });
    } catch (error) {
      fail(toTransportError(error).message, error);
      summary.reload();
    }
  };

  const togglePin = async (): Promise<void> => {
    menu.current?.removeAttribute('open');
    if (!thread) return;
    try {
      await transport.call('thread.pin', { threadId, pinned: !thread.isPinned });
    } catch (error) {
      fail(toTransportError(error).message, error);
    }
  };

  const archive = async (): Promise<void> => {
    menu.current?.removeAttribute('open');
    if (!thread) return;
    try {
      if (!thread.isArchived && thread.workspace === 'worktree' && !removed && transport.supports('git.worktrees')) {
        // 用户点归档时再读取这个目录。日常打开会话不应扫描每个项目的磁盘。
        const result = await transport.call('git.worktrees', { threadId });
        const tree = result.worktrees.find(item => item.threadId === threadId);
        if (tree) {
          setConfirm({ kind: 'archive', tree });
          return;
        }
      }
      await transport.call('thread.archive', { threadId, archived: !thread.isArchived });
      toast({ title: t(detailMessages, thread.isArchived ? 'unarchivedDone' : 'archivedDone'), tone: 'success' });
    } catch (error) {
      fail(toTransportError(error).message, error);
    }
  };

  const archiveWithChoice = async (expectedCleanup?: string): Promise<void> => {
    if (!worktree) return;
    setConfirm(null);
    try {
      await transport.call('thread.archive', {
        threadId, archived: true, ...(expectedCleanup ? { expectedCleanup } : { keepWorktree: true }),
      });
      toast({ title: t(detailMessages, 'archivedDone'), tone: 'success' });
      summary.reload();
    } catch (error) {
      fail(toTransportError(error).message, error);
    }
  };

  const archiveAndCleanup = async (): Promise<void> => {
    if (!worktree || !mayClean) return;
    setConfirm(null);
    try {
      await transport.call('thread.archive', { threadId, archived: true, keepWorktree: true });
      try {
        await transport.call('git.cleanupWorktree', confirmedCleanup(worktree));
        summary.reload();
        toast({ title: t(detailMessages, 'archivedDone'), tone: 'success' });
      } catch (error) {
        toast({
          title: t(detailMessages, 'archivedDone'),
          description: t(detailMessages, 'worktreeCleanupUnavailable', { message: toTransportError(error).message }),
          tone: 'warning',
          durationMs: 8000,
        });
      }
    } catch (error) {
      fail(toTransportError(error).message, error);
    }
  };

  if (!thread && !summary.loading) {
    return (
      <div className="m-page">
        <Link className="m-thread__back" {...returnLink}>
          <BackIcon />
          {back}
        </Link>
        <EmptyState title={t(detailMessages, 'missingTitle')} description={t(detailMessages, 'missingBody')} />
      </div>
    );
  }

  const raw = !removed && thread?.provider.capabilities.output === 'terminal' && transport.supportsTerminal('agent');
  const canInspectHistory = !removed && (transport.kind !== 'live' || transport.supports('checkpoint.list'));
  const checkpointTitle = t(detailMessages,
    thread?.provider.capabilities.supportsRollback && transport.supports('checkpoint.revert') ? 'checkpoints' : 'snapshots');
  const historyAction = <button type="button" className={canManage ? 'm-menu__item' : 'm-icon-button'}
    data-checkpoints="" title={checkpointTitle} onClick={() => {
      menu.current?.removeAttribute('open');
      menu.current?.querySelector('summary')?.focus();
      setRollbackOpen(true);
    }}>
    <Icon name="clock" /><span className={canManage ? undefined : 'm-thread__caption'}>{canManage ? checkpointTitle : (en ? 'History' : '检查点')}</span>
  </button>;
  // Shell 必须由用户在此连接的此对话中打开。原始 PTY 只接回原有的智能体。
  const tools = toolList(transport, thread, removed, en);
  const primary = thread?.delegatedFrom ?? thread?.sideOf;
  const openRace = canListTasks && !primary && thread?.projectId && !removed &&
    transport.supports('race.list') && transport.supports('race.compare')
    ? (prompt = '') => { panel.close(); tasks.show(undefined, true, prompt); } : undefined;
  const access = registerWorkspace({ threadId, transport, scope: workspace.scope, tools, open: setTerminal, race: openRace });
  const parentLink = primary && '/threads/' + encodeURIComponent(primary);
  const parentLabel = en ? 'Back to parent chat' : '返回主对话';
  const taskClosed = !!thread?.delegationState && !['running','waiting','completed'].includes(thread.delegationState);
  const sideAvailable = tools.some(t => t.tool === 'side');
  const parentView = thread?.childCount || (tasks.open && canListTasks) || workspace.selected?.tool === 'side';
  const family = thread?.delegatedFrom ? (en ? 'Child chat' : '子对话') + (thread.taskNumber ? ' #' + thread.taskNumber : '')
    : thread?.sideOf ? (en ? 'Side chat' : '侧边聊天')
    : parentView ? (en ? 'Parent chat' : '主对话') : null;
  const requested = canListTasks && tasks.open ? 'tasks' : workspace.selected ? workspace.selected.tool : desktop && raw && transport.kind === 'live' ? 'agent' : null;
  const tool = tools.find(item => item.tool === requested);
  const active = tool?.tool ?? (requested === 'agent' && raw ? 'agent' : null);
  const terminal = active === 'user' || active === 'agent' ? active : null;
  const docked = desktop && !!active;
  const showDetails = panel.open && !docked;
  const terminalLabel = terminal ? t(detailMessages, terminal === 'agent' ? 'terminalAgentLabel' : 'terminalHostLabel') : tool?.label ?? '';

  const terminalContent = terminal && <Suspense fallback={<p className="m-composer__hint">{t(detailMessages, 'terminalLoading')}</p>}>
    {terminal === 'user' && transport.supports('terminal.createUser') ?
      <UserTerminal key={threadId} threadId={threadId} label={terminalLabel} archived={!!thread?.isArchived} /> :
      <TerminalView key={threadId + ':' + terminal} threadId={threadId} session={terminal} label={terminalLabel} />}
  </Suspense>;
  const body = active === 'tasks' && thread ?
    <TaskSheet key={threadId} thread={thread} events={feed.events} narrow={narrow} inline={desktop} close={tasks.close} /> : active && active !== 'tasks' && active !== 'user' && active !== 'agent' && thread ?
    <PanelContent key={JSON.stringify([workspace.scope, threadId, active])} tool={active} thread={thread}
      linkedSide={workspace.side} unpin={() => workspace.open('side')}
      value={workspace.selected?.value} close={() => setTerminal(null)}
      delegate={canListTasks && transport.supports('delegation.create') ? () => setTerminal('tasks') : undefined} /> : terminalContent;
  const content = thread && (active === 'tasks' || active === 'side') ?
    <PanelInbox.Provider value={{ sourceId: thread.id, environmentId: thread.environmentId, items: inbox.data?.items ?? [],
      stale: !!inbox.error || inbox.refreshing, busy: busyItemId, respond: resolve }}>{body}</PanelInbox.Provider> : body;
  const shellButton = !removed && transport.supportsTerminal('user') ?
    <button key="user" data-workspace-tool="terminal" type="button" className="m-icon-button"
              title={t(detailMessages, 'terminal')} ref={terminalButton} data-workspace-terminal="" aria-expanded={terminal === 'user'}
              aria-pressed={terminal === 'user'} onClick={() => setTerminal(terminal === 'user' ? null : 'user')}>
              <Icon name="terminal" /><span className="m-thread__caption" aria-hidden="true">{en ? 'Terminal' : '终端'}</span><span className="m-sr">{t(detailMessages, 'terminal')}</span>
            </button> : null;
  const rail = <WorkspaceRail tools={tools} phone={narrow} desktop={desktop} active={active} state={{ ...workspace, open: setTerminal }} terminal={shellButton} />;
  const hide = () => {
    const trigger = workspace.toolbar.current?.querySelector<HTMLButtonElement>('[aria-pressed=true]');
    setTerminal(null);
    (terminal === 'agent' ? input.current : trigger ?? workspace.button.current)?.focus({ preventScroll: true });
  };

  return (
    <div ref={access} className={`m-page m-thread${transport.kind === 'live' ? ' m-thread--live' : ''}${thread?.provider.capabilities.output === 'terminal' ? ' m-thread--terminal' : ''}`}>
      <header className="m-thread__head">
        <div className="m-thread__title-row">
          {narrow && <div className="m-thread__mobile-back">
            <Link className="m-icon-button m-app__link" {...returnLink} aria-label={back} title={back}>
              <Icon name="back" size={19} /></Link>
            {(!linked || linked === rootId) && <Link className="m-icon-button m-app__link" to="/inbox" aria-label={en ? 'All inbox items' : '全部待办'} title={en ? 'All inbox items' : '全部待办'}>
              <Icon name="inbox" size={18} /></Link>}
          </div>}
          <div className="m-thread__crumbs">
            {!narrow && thread && <Link className="m-thread__project" {...returnLink} title={fromBoard || fromBots || fromTriggers ? back : thread.cwd}>
              {fromBoard ? <><Icon name="board" size={15}/><span>{en?'Board':'对话看板'}</span></> :
                fromTriggers ? <><Icon name="clock" size={15}/><span>{en?'Scheduled tasks':'定时任务'}</span></> :
                fromBots ? <><Icon name="chat" size={15}/><span>{en?'Chat bots':'聊天机器人'}</span></> :
                <><ProjectMark title={thread.projectTitle} /><span>{thread.projectTitle || (en ? 'No project' : '临时对话')}</span></>}
            </Link>}
            {!narrow && <span className="m-thread__separator" aria-hidden="true">/</span>}
            {thread && (primary || parentView || sideAvailable) && <ChatRoles key={thread.id}
              role={thread.delegatedFrom ? 'child' : thread.sideOf ? 'side' : 'main'}
              parent={thread.delegatedFrom && desktop && canListTasks ? parentLink + '?child=' + encodeURIComponent(threadId) : parentLink || undefined}
              openChildren={canListTasks && !primary ? () => setTerminal('tasks') : undefined}
              openSide={sideAvailable ? () => setTerminal('side') : undefined} />}
            <h1 className="m-thread__title" title={thread?.title}>{thread?.title ?? '…'}</h1>
          </div>
          <div className="m-thread__actions">
            {running && (transport.kind !== 'live' || transport.supports('thread.stop')) ? (
              <Button size="sm" variant="danger" data-thread-stop="" disabled={checkingStop} onClick={() => void stop()}>
                <StopIcon />
                {canWithdraw ? t(profileMessages, 'withdraw') : t(detailMessages, 'stop')}
              </Button>
            ) : null}
            {reviewable && transport.supports('change.get') && (
              <Link className="m-icon-button" to={'/review/' + threadId} title={t(detailMessages, 'reviewChanges')}>
                <Icon name="file" /><span className="m-thread__caption" aria-hidden="true">{en ? 'Review' : '审查'}</span><span className="m-sr">{t(detailMessages, 'reviewChanges')}</span>
              </Link>
            )}
            {!desktop && shellButton}
            {!canManage && canInspectHistory && historyAction}
            <button type="button" className="m-icon-button" data-conversation-details="" aria-expanded={showDetails} aria-pressed={showDetails}
              aria-label={en ? 'Thread details' : '对话详情'} title={en ? 'Thread details' : '对话详情'}
              onClick={() => {
                if (docked) setTerminal(null);
                if (!docked || !panel.open) panel.toggle();
              }}><Icon name="panelRight" /><span className="m-thread__caption">{en ? 'Details' : '详情'}</span></button>
            {!desktop && rail}
            {canManage && <details className="m-thread__more" ref={menu}>
              <summary className="m-icon-button" title={t(detailMessages, 'more')}>
                <Icon name="more" /><span className="m-sr">{t(detailMessages, 'more')}</span>
              </summary>
              <div className="m-menu" role="group" aria-label={t(detailMessages, 'more')}>
                {canInspectHistory && historyAction}
                {offerWait && <button type="button" className="m-menu__item" data-wait-open="" onClick={() => {
                  menu.current?.removeAttribute('open');
                  setWaitPanel({ id: thread.id, seq: thread.lastSeq });
                }}><SnoozeIcon />{locale === 'en' ? 'Set a wait' : '设置等待'}</button>}
                {canRetry && (transport.kind !== 'live' || transport.supports('thread.retry')) ? (
                  <button type="button" className="m-menu__item" onClick={() => void retry()}>
                    <RetryIcon />
                    {t(detailMessages, 'retry')}
                  </button>
                ) : null}
                <button type="button" className="m-menu__item" disabled={transport.kind === 'live' && !transport.supports?.('thread.pin')} onClick={() => void togglePin()}>
                  <PinIcon />
                  {t(detailMessages, thread?.isPinned ? 'unpin' : 'pin')}
                </button>
                <button type="button" className="m-menu__item" onClick={() => void archive()}>
                  <ArchiveIcon />
                  {t(detailMessages, thread?.isArchived ? 'unarchive' : 'archive')}
                </button>
              </div>
            </details>}
          </div>
        </div>

        {parentLink && <div className="m-thread-family">
          <Link to={parentLink} data-parent-chat=""><Icon name="back" size={14} />{parentLabel}</Link>
          <span title={thread?.parentTitle} dir="auto">{thread?.parentTitle}</span>
          {desktop && (thread?.delegatedFrom || thread?.sideOf) && <Link to={parentLink +
            (thread.delegatedFrom ? '?child=' : '?side=') + encodeURIComponent(thread.id)}
            data-parent-split="">{en ? 'View side by side' : '与主对话并排查看'}</Link>}
        </div>}
        <div className="m-thread__status-row" data-quiet={thread?.status === 'idle' && !thread.waitingFor && !thread.isArchived &&
          !thread.isPinned && !thread.statusReason?.startsWith('background:') && thread.statusReason !== 'verify:running' &&
          thread.mode !== 'fullAccess' && contextPct === null}>
          {thread && narrow && <span className="m-thread__meta m-thread__mobile-meta">
            <ProjectMark title={thread.projectTitle} />
            <span>{thread.provider.instanceId ? thread.provider.label : driverName(thread.driverId, en)}</span>
          </span>}
          {thread ? <ThreadStatusBadge status={thread.status} reason={thread.statusReason} /> : null}
          {thread && transport.kind === 'live' && <WaitInfo key={thread.id} thread={thread} reload={summary.reload} editable={canWait} />}
          {thread && canWithdraw && <span role="status" className="m-thread__waiting">
            {waiting?.kind === 'capacity' ? t(profileMessages, 'capacity', { ...waiting, name: thread.provider.label })
              : waiting?.kind === 'rateLimited' ? t(profileMessages, 'limited', { name: thread.provider.label,
                time: new Date(waiting.resetAt).toLocaleString(locale), position: waiting.position })
              : t(profileMessages, 'preparing', { name: thread.provider.label })}
            {(thread.pendingFollowUps ?? 0) > 0 && ' ' + t(profileMessages, 'willCancel')}
          </span>}
          {thread && contextPct !== null && <span className="m-thread__context"
            title={locale === 'en' ? 'Last context usage reported by the agent' : '智能体最近一次上报的上下文占用'}>
            <progress max={100} value={contextPct} aria-hidden />
            {locale === 'en' ? 'Context' : '上下文'} {contextPct.toLocaleString(locale, { maximumFractionDigits: 1 })}%
          </span>}
          {thread?.waitingFor && transport.kind !== 'live' ? (
            <span className="m-thread__waiting">
              {t(detailMessages, 'waitingFor', { reason: thread.waitingFor.reason })}
              {thread.waitingFor.wakeSource ? ` · ${t(detailMessages, 'wakeSource', { source: thread.waitingFor.wakeSource })}` : ''}
            </span>
          ) : null}
          {thread?.mode === 'fullAccess' ? <Badge tone="warning">{t(sharedMessages, 'notIsolated')}</Badge> : null}
          {thread?.isArchived ? <Badge>{t(detailMessages, 'archivedBadge')}</Badge> : null}
          {thread?.isPinned ? (
            <span className="m-thread__pin" title={t(sharedMessages, 'pinned')}>
              <PinIcon />
            </span>
          ) : null}
        </div>

      </header>
      <div className="m-thread__space" onClick={event => {
        if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[data-chat-url]');
        if (!link || !tools.some(item => item.tool === 'browser') || readDeviceSettings().browserLinks !== 'side') return;
        event.preventDefault();
        setTerminal('browser', link.href);
      }}>
      <div className="m-thread__layout" data-inspector={!!thread && showDetails && panel.wide}
        data-terminal={docked ? active : undefined} data-paired-chat={docked && (active === 'tasks' || active === 'side') ? active : undefined}>
        {thread && <ThreadInspector reported={reported} panel={{ ...panel, open: showDetails }} thread={thread}
          openTasks={canListTasks ? () => { panel.close(); tasks.show(); } : undefined}
          modeDisabled={canWithdraw || (transport.kind === 'live' && !transport.supports('thread.setMode'))}
          setMode={mode => void setMode(mode)}>
          {thread && transport.supports('thread.issue') && <ThreadIssues key={threadId} threadId={threadId}
              issues={summary.data?.issues ?? []} archived={thread.isArchived} reload={summary.reload} />}
            {summary.data?.pr && <a className="m-btn m-btn--sm" href={summary.data.pr.url} target="_blank" rel="noopener noreferrer"
              title={summary.data.pr.title}>PR #{summary.data.pr.id} · {summary.data.pr.snapshot
                ? (locale === 'en' ? summary.data.pr.state : ({ open: '开放中', closed: '已关闭', merged: '已合并' })[summary.data.pr.state])
                : (locale === 'en' ? 'Open at creation' : '创建时已开放')} ↗</a>}
        </ThreadInspector>}
        <div className="m-thread__conversation">
          <Transcript key={'transcript-' + threadId}
            feed={feed}
            openTask={canListTasks ? tasks.show : undefined}
            replyInParent={canSend && !removed && !thread?.isArchived && !interruptedRestore &&
              !pendingApproval && !pendingQuestion && thread?.statusReason !== 'checkpoint-failed' &&
              thread?.provider.capabilities.output === 'structured'
              ? () => input.current?.focus({ preventScroll: true }) : undefined}
            pending={items}
            resolved={resolved}
            busyItemId={busyItemId}
            onResolve={(item, response) => void resolve(item, response)}
          />

          {transport.kind === 'live' && !desktop && raw && terminal !== 'agent' ?
            <section className="m-thread__live-terminal">
              <Suspense fallback={<p className="m-composer__hint">{t(detailMessages, 'terminalLoading')}</p>}>
                <TerminalView key={threadId} threadId={threadId} session="agent" label={t(detailMessages, 'terminalAgentLabel')} />
              </Suspense>
            </section> : null}

          {!removed && interruptedRestore &&
            <div role="alert" data-restore-interrupted="" className="m-composer__hint">
              <p>{t(detailMessages, 'interruptedRestore')}</p>
              <Button size="sm" onClick={() => setRollbackOpen(true)}>{t(detailMessages, 'snapshots')}</Button>
            </div>}
          {removed ? <p className="m-composer__hint">{t(detailMessages, 'removedWorktree')}</p> :
            taskClosed && parentLink ? <p className="m-composer__hint" data-child-closed="">
              {thread?.delegationState === 'stopped' ? (en ? 'This delegated task was stopped.' : '这次委派已停止。') :
                en ? 'This child chat cannot receive messages right now.' : '这个子对话目前无法接收消息。'}{' '}
              <Link to={parentLink + '?child=' + encodeURIComponent(threadId)}>{en ? 'View task in parent chat' : '回到主对话查看任务'}</Link>
            </p> :
            canSend ? <Composer recipient={family} key={'composer-' + threadId} inputRef={input} thread={thread} running={running} pendingApproval={Boolean(pendingApproval)} pendingQuestion={Boolean(pendingQuestion)}
              reported={reported} work={summary.data?.work}
              openHistory={canInspectHistory ? () => setRollbackOpen(true) : undefined}
              openTasks={canListTasks && transport.supports('delegation.create') && !thread?.isArchived
                ? proposal => { panel.close(); tasks.compose(proposal); } : undefined}
              openRace={!thread?.isArchived && transport.supports('race.create') ? openRace : undefined}
              workspaceActions={{
                browser: tools.some(t => t.tool === 'browser') ? () => setTerminal('browser') : undefined,
                files: tools.some(t => t.tool === 'files') ? () => setTerminal('files') : undefined,
                pr: tools.some(t => t.tool === 'pr') ? () => setTerminal('pr') : undefined,
                side: tools.some(t => t.tool === 'side') && !thread?.isArchived && transport.supports('thread.createSide')
                  ? () => { selectSide(''); setTerminal('side', newClientId()); } : undefined,
              }}
              openShell={!removed && transport.supportsTerminal('user') ? () => setTerminal('user') : undefined}
              openTerminal={raw ? () => setTerminal(terminal === 'agent' ? null : 'agent') : undefined} onAccepted={summary.reload} />
            : <p className="m-composer__hint">{canManage
              ? (locale === 'en' ? 'You can respond to requests. Sending messages requires terminal access.' : '可处理审批和提问。发送新消息需操作终端权限。')
              : t(sharedMessages, 'readOnlyHere')}</p>}
        </div>
        {docked && <Suspense fallback={<p role="status">{en ? 'Loading…' : '正在加载…'}</p>}>
          <TerminalDock key={active} agent={terminal === 'agent'} label={terminalLabel} tool={tool} close={hide}>
            {content}
          </TerminalDock>
        </Suspense>}
      </div>
      {desktop && rail}
      </div>

      {waitPanel?.id === threadId && thread && <WaitPanel key={threadId} thread={thread} expectedLastSeq={waitPanel.seq}
        close={() => setWaitPanel(null)} reload={summary.reload} />}
      {!desktop && active !== 'tasks' && <Sheet
        title={terminalLabel}
        headerAction={<Button size="sm" variant="ghost" data-hide-tool="" onClick={() => setTerminal(null)}>
          <Icon name="back" size={15} />{terminal ? t(detailMessages, 'hideTerminal') : en ? 'Back to chat' : thread?.delegatedFrom ? '返回子对话' : thread?.sideOf ? '返回侧边聊天' : '返回主对话'}
        </Button>}
        open={active !== null}
        onClose={() => setTerminal(null)}
        side={narrow ? 'bottom' : 'right'}
        className={terminal ? 'm-thread__terminal-sheet' : 'm-thread__tool-sheet'}
      >
        {content}
      </Sheet>}

      {!desktop && active === 'tasks' && content}
      {rollbackOpen && thread && !removed && <Suspense fallback={null}>
        <RollbackSheet key={threadId} onClose={() => setRollbackOpen(false)} narrow={narrow} thread={thread} reload={summary.reload} />
      </Suspense>}

      {confirm?.kind === 'stop' && confirm.threadId === threadId && thread && running && canListTasks &&
        <confirm.Dialog thread={thread} tasks={confirm.tasks} links={confirm.links} reload={reloadSummary} close={() => setConfirm(null)} />}
      <Dialog
        open={worktree !== null}
        onClose={() => setConfirm(null)}
        title={t(detailMessages, 'archiveWorktreeTitle')}
        footer={
          <>
            <Button onClick={() => setConfirm(null)}>{t(detailMessages, 'cancel')}</Button>
            <Button onClick={() => void archiveWithChoice()}>
              {t(detailMessages, 'archiveKeepWorktree')}
            </Button>
            {policy ? <Button variant="danger" onClick={() => void archiveWithChoice(policy.version)}>
              {policy.mode === 'keepDays' ? t(detailMessages, 'archiveAfterDays', { days: policy.days })
                : t(detailMessages, 'archiveOnMerge')}
            </Button> : mayClean && <Button variant="danger" onClick={() => void archiveAndCleanup()}>
              {t(detailMessages, 'archiveRemoveWorktree')}
            </Button>}
          </>
        }
      >
        {worktree && <>
          <p>{t(detailMessages, 'archiveWorktreeBody', { size: worktree.diskEstimate === 'unknown' ? '—'
            : (worktree.diskEstimate === 'partial' ? '≥ ' : '') + worktreeSize(worktree.diskBytes, locale) })}</p>
          <code className="m-wt__path">{worktree.path}</code>
          {policy && <p>{policy.mode === 'keepDays'
            ? t(detailMessages, 'archiveDaysHint', { days: policy.days })
            : t(detailMessages, 'archiveMergeHint', { branch: worktree.baseBranch })}</p>}
          {(mayClean || policy) && <p>{t(worktreeMessages, 'removalEffect')}</p>}
          {!mayClean && <p>{t(worktreeMessages, worktree.cleanupBlocked ?? 'unavailable')}</p>}
        </>}
      </Dialog>
    </div>
  );
}
