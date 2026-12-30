/**
 * 线程列表：按状态、环境与关键词筛选，置顶、最近与归档分组。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useLazyComponent } from '../../../lib/useLazyComponent.ts';
import { useTransport, useTransportSupports } from '../../../app/transport.tsx';
import { useRef, type JSX } from 'react';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { Badge, Button, EmptyState, Sheet } from '@marina/ui';
import { useLocale, useT, type Locale } from '../../../lib/i18n/index.ts';
import { Link, navigate, useRoute } from '../../../lib/router.ts';
import type { ThreadSummary } from '../../../lib/transport.ts';
import { ThreadStatusBadge } from '../shared/components.tsx';
import { compactAge } from '../shared/format.ts';
import { activity, chatOrder } from '../shared/activity.ts';
import { useThreadDirectory } from '../shared/useThreadDirectory.ts';
import { useNow, usePhoneLayout } from '../shared/hooks.ts';
import { AgentMark, Icon, ProjectMark } from '../../../app/shell/Icon.tsx';
import { useDeviceSettings } from '../../../lib/deviceSettings.ts';
import { chatLink, chatTree, type ChildOpen, type FamilyDirectory } from '../shared/family.ts';
import { ProjectGroups } from '../../../app/shell/ThreadRail.tsx';
import { driverName, modelName } from '../models/choice.ts';
import { startChat } from '../new/chat-entry.ts';
import { listMessages } from './messages.ts';
import './ThreadListPage.css';

const filters = ['allThreads', 'needsAction', 'working', 'archivedBadge'] as const;
type Filter = (typeof filters)[number];

function matches(thread: ThreadSummary, filter: Filter): boolean {
  return filter === 'allThreads' ? !thread.isArchived : activity(thread) === filter;
}

const loadBoard = () => import('./ThreadBoard.tsx').then(module => module.default);

function BoardView(props: {scope:string; all: ThreadSummary[]; rows: ThreadSummary[]; archived: boolean; en: boolean; now: number}) {
  const { Component, failed, retry } = useLazyComponent(loadBoard);
  if (Component) return <Component key={String(props.archived)} {...props} />;
  if (!failed) return <p role="status">{props.en ? 'Loading board…' : '正在加载看板…'}</p>;
  return <div role="alert" className="m-error">{props.en ? 'Board unavailable.' : '看板暂时无法加载。'}
    <Button onClick={retry}>{props.en ? 'Retry' : '重试'}</Button>
  </div>;
}

export default function ThreadListPage(): JSX.Element {
  const t = useT();
  const locale = useLocale();
  const now = useNow();
  const { query } = useRoute();
  const [environmentId, setEnvironmentId] = useVisitState<string | undefined>('threads.environment', undefined);
  const [search, setSearch] = useVisitState('threads.search', '');
  const [filter, setFilter] = useVisitState<Filter>('threads.filter', 'allThreads');
  const showArchived = filter === 'archivedBadge';
  const canCreate = useTransportSupports('thread.create');
  const sheetOpen = canCreate && query.get('new') === '1';
  const phone = usePhoneLayout();
  const projectList = !sheetOpen && query.get('view') === 'projects';
  const client = useTransport();
  const hasBoard = useTransportSupports('thread.board') && client.supports('thread.board') &&
    client.session?.kind !== 'guest' && !client.session?.guestThreadId;
  const board = hasBoard && (query.get('view') === 'board' || projectList && query.get('layout') === 'board');
  const openedHere = useRef(false);
  const closeProjects = () => {
    // 原生对话框 close 也可能在路由已切换后触发。
    if (!projectList || !location.hash.startsWith('#/threads?') ||
      new URLSearchParams(location.hash.split('?')[1]).get('view') !== 'projects') return;
    if (openedHere.current) history.back();
    else navigate(board ? '/threads?view=board' : '/threads', { replace: true });
  };

  const threads = useThreadDirectory(true, showArchived);

  const en = locale === 'en';
  const phrase = search.trim().toLowerCase();
  const available = threads.data?.threads ?? [];
  const directory = { visible: new Map(available.map(item => [item.id, item])),
    side: client.supports('thread.sideChats') };
  const canBrowse = phone && available.some(thread => !thread.isArchived && thread.projectId);
  const environments = new Map(available.map(thread => [thread.environmentId, thread.environmentName]));
  const list = available.filter(thread => matches(thread, filter) && (!environmentId || thread.environmentId === environmentId) &&
    (!phrase || [thread.title, thread.projectTitle, thread.environmentName, thread.branch, thread.provider.label, thread.model, thread.driverId]
      .some(text => text?.toLowerCase().includes(phrase)))).sort(chatOrder);
  const pinned = chatTree(list.filter(thread => thread.isPinned && !thread.isArchived)).map(r => r.item);
  const recent = chatTree(list.filter(thread => !thread.isPinned && !thread.isArchived)).map(r => r.item);
  const archived = list.filter((thread) => thread.isArchived);
  const filtering = !!phrase || environmentId !== undefined || filter !== 'allThreads';

  return (
    <div className="m-page m-threads" data-board-view={board || undefined}>
      <header className="m-page-head">
        <h1>
          {board ? (en ? 'Board' : '对话看板') : t(listMessages, 'title')}
          {list.length > 0 ? <span className="m-page-head__count">{t(listMessages, 'count', { count: list.length })}</span> : null}
        </h1>
        <div className="m-threads__actions">
        {hasBoard && <button type="button" className="m-threads__view" data-board-switch
          onClick={()=>navigate(board ? '/threads' : '/threads?view=board',{replace:true})}>
          <Icon name={board?'list':'board'} size={15} />
          {board ? (en?'List':'列表') : (en?'Board':'看板')}
        </button>}
        {canCreate && phone && <div className="m-page-head__side">
          <Button variant="primary" onClick={() => startChat()} aria-label={t(listMessages, 'newThread')} title={t(listMessages, 'newThread')}>
            <Icon name="compose" size={16} />
            <span>{t(listMessages, 'newThread')}</span>
          </Button>
        </div>}
        </div>
      </header>

      <div className="m-threads__tools">
      <label className="m-threads__search">
        <Icon name="search" size={16} />
        <input type="search" value={search} placeholder={canBrowse ? (en ? 'Filter chats' : '筛选对话')
          : (en ? 'Filter by title, project or agent' : '按标题、项目或智能体筛选')}
          aria-label={en ? 'Filter threads' : '筛选对话'} onChange={event => setSearch(event.target.value)}
          onKeyDown={event => { if (event.key === 'Escape') setSearch(''); }} />
      </label>
      {canBrowse && <button type="button" className="m-threads__projects" aria-haspopup="dialog"
        onClick={() => { openedHere.current = true; navigate(board ? '/threads?view=projects&layout=board' : '/threads?view=projects'); }}>
        <Icon name="folder" size={16} />{en ? 'Projects' : '项目'}
      </button>}
      {environments.size > 1 || environmentId ? <select aria-label={t(listMessages, 'allEnvironments')}
        value={environmentId ?? ''} onChange={event => setEnvironmentId(event.target.value || undefined)}>
        <option value="">{t(listMessages, 'allEnvironments')}</option>
        {Array.from(environments, ([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select> : null}
      {board ? <label className="m-threads__scope" data-active={filter !== 'allThreads' || undefined}>
        <Icon name="filter" size={16} />
        <span>{filter === 'allThreads' ? (en ? 'Filter' : '筛选') : t(listMessages,filter)}</span>
        <select aria-label={en ? 'Filter board' : '筛选看板'} value={filter} onChange={e=>setFilter(e.target.value as Filter)}>
          {filters.map(value=><option key={value} value={value}>{t(listMessages,value)}</option>)}
        </select>
      </label> : <div className="m-chips" role="group" aria-label={en ? 'Thread status' : '对话状态'}>
        {filters.map(value => <button key={value} type="button" className="m-chip" data-filter={value}
          aria-pressed={filter === value} onClick={() => setFilter(value)}>{t(listMessages, value)}</button>)}
      </div>}
      </div>

      {threads.error ? (
        <div className="m-error" role="alert">
          <span>{t(listMessages, 'loadFailed')}</span>
          <p className="m-error__detail">{threads.error.message}</p>
          <Button onClick={threads.reload}>{t(listMessages, 'retry')}</Button>
        </div>
      ) : null}

      {threads.loading ? (
        <div className="m-skeleton" aria-hidden>
          <div className="m-skeleton__row" />
          <div className="m-skeleton__row" />
          <div className="m-skeleton__row" />
        </div>
      ) : null}

      {!threads.loading && !threads.error && list.length === 0 ? (
        <EmptyState
          title={t(listMessages, filtering ? 'emptyFilteredTitle' : 'emptyTitle')}
          description={phrase ? (en ? 'Try a different search.' : '换个关键词试试。')
            : filtering ? t(listMessages, 'emptyFilteredBody')
            : canCreate ? t(listMessages, 'emptyBody') : (en ? 'Chats started on the host will appear here.' : '主机上创建的对话会显示在这里。')}
          action={
            filtering ? (
              <Button
                onClick={() => {
                  setEnvironmentId(undefined);
                  setFilter('allThreads');
                  setSearch('');
                }}
              >
                {t(listMessages, 'clearFilters')}
              </Button>
            ) : null
          }
        />
      ) : null}

      {board && list.length > 0 && <BoardView scope={JSON.stringify([filter,phrase,environmentId])} all={available} rows={list} archived={showArchived} en={en} now={now} />}
      {!board && <>
      <ThreadGroup directory={directory} title={t(listMessages, 'pinnedGroup')} threads={pinned} now={now} locale={locale} />
      <ThreadGroup directory={directory} title={t(listMessages, 'recentGroup')} threads={recent} now={now} locale={locale} />
      <ThreadGroup directory={directory} title={t(listMessages, 'archivedGroup')} threads={archived} now={now} locale={locale} />
      </>}

      <Sheet historyBacked className="m-project-drawer" side="bottom" open={projectList} onClose={closeProjects}
        title={en ? 'Chats by project' : '按项目浏览对话'}
        headerAction={<button className="m-icon-button" aria-label={en ? 'Close' : '关闭'} type="button" onClick={closeProjects}>
          <Icon name="close" /></button>}>
        <div className="m-rail">
          {threads.loading && !available.length ? <p role="status">{en ? 'Loading…' : '加载中…'}</p>
            : threads.error ? <Button onClick={threads.reload}>{t(listMessages, 'retry')}</Button>
            : !available.some(thread => !thread.isArchived) ? <p>{t(listMessages, 'emptyTitle')}</p>
            : <ProjectGroups rows={available} canCreate={canCreate} now={now} />}
        </div>
      </Sheet>
    </div>
  );
}

function ThreadGroup(props: { directory: FamilyDirectory; title: string; threads: ThreadSummary[]; now: number; locale: Locale }): JSX.Element | null {
  const { childOpen } = useDeviceSettings();
  if (props.threads.length === 0) return null;
  return (
    <section className="m-threads__group">
      <h2 className="m-threads__group-title">{props.title}</h2>
      <div className="m-threads__list">
        {props.threads.map((thread) => (
          <ThreadRow directory={props.directory} childOpen={childOpen} key={thread.id} thread={thread} now={props.now} locale={props.locale} />
        ))}
      </div>
    </section>
  );
}

function ThreadRow(props: { directory: FamilyDirectory; childOpen: ChildOpen; thread: ThreadSummary; now: number; locale: Locale }): JSX.Element {
  const t = useT();
  const { thread } = props;
  return (
    <Link className="m-threads__row" to={chatLink(thread, thread.isArchived ? 'page' : props.childOpen, thread.isArchived ? undefined : props.directory)} data-child={thread.delegatedFrom ? true : undefined}>
      <ProjectMark title={thread.projectTitle} />
      <div className="m-threads__row-main">
        <div className="m-threads__row-title">
          {thread.isPinned ? (
            <span className="m-threads__pin">
              <Icon name="pinned" size={13} />
            </span>
          ) : null}
          {thread.delegatedFrom ? <span className="m-rail-child">{props.locale === 'en' ? 'Child' : '子对话'}{thread.taskNumber && ' #' + thread.taskNumber}</span> :
            thread.sideOf ? <span className="m-rail-child">{props.locale === 'en' ? 'Side' : '侧聊'}</span> :
            thread.childCount ? <span className="m-rail-parent">{props.locale === 'en' ? 'Parent' : '主对话'}</span> : null}
          <span className="m-threads__title-text" title={thread.title}>{thread.title}</span>
          {thread.isArchived ? <Badge>{t(listMessages, 'archivedBadge')}</Badge> : null}
        </div>
        <div className="m-threads__row-meta">
          {thread.parentTitle && <><span>{props.locale === 'en' ? 'Parent · ' : '主对话 · '}{thread.parentTitle}</span><span aria-hidden>·</span></>}
          <span>{thread.projectTitle ?? (props.locale === 'en' ? 'Temporary thread' : '临时线程')}</span>
          <span aria-hidden>·</span>
          <span>{thread.environmentName}</span>
          {thread.branch && <><Icon name="branch" size={12} /><code title={thread.branch}>{thread.branch}</code></>}
        </div>
      </div>
      <span className="m-threads__agent" title={thread.provider.label}>
        <AgentMark id={thread.driverId} size={15} />
        <span>{thread.model ? modelName(thread.model) : thread.provider.instanceId ? thread.provider.label : driverName(thread.driverId, props.locale === 'en')}</span>
      </span>
      <div className="m-threads__row-side">
        {thread.openInboxCount > 0 && thread.status !== 'failed' && !thread.statusReason?.startsWith('verify:')
          ? <span className="m-threads__pending">{t(listMessages, 'openInboxShort', { count: thread.openInboxCount })}</span>
          : <ThreadStatusBadge status={thread.status} reason={thread.statusReason} />}
      </div>
      <time className="m-threads__time" title={new Date(thread.updatedAt).toLocaleString(props.locale)}
        dateTime={new Date(thread.updatedAt).toISOString()}>
        {compactAge(thread.updatedAt, props.now, props.locale === 'en')}
      </time>
    </Link>
  );
}
