import { useThreadDirectory } from '../../threads/shared/useThreadDirectory.ts';
import { useState } from 'react';
import { Badge, Button, EmptyState, Input } from '@marina/ui';
import type { ThreadSummary } from '@marina/contracts';
import { Icon, ProjectMark } from '../../../app/shell/Icon.tsx';
import { useTransport, useTransportSupports } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link } from '../../../lib/router.ts';
import { projectName } from '../../inbox/aggregate.ts';
import { OfflineReviews, useOfflineReviews } from '../../offline/Offline.tsx';
import { ThreadStatusBadge } from '../../threads/shared/components.tsx';
import { useDebouncedCallback, useTransportCall, useTransportEvents } from '../../threads/shared/hooks.ts';
import { checkState } from '../../threads/shared/verification.ts';
import '../review.css';
import './queue.css';

function ReviewRow({ thread, pending }: { thread: ThreadSummary; pending: boolean }) {
  const en = useLocale() === 'en';
  const project = thread.projectTitle || projectName(thread.cwd);
  const title = thread.title || (en ? 'Untitled thread' : '未命名线程');
  const verification = checkState(thread.statusReason, en);
  return <Link to={'/review/' + encodeURIComponent(thread.id) + '?from=queue'} className="m-review__item" title={thread.cwd}>
    <ProjectMark title={project} />
    <div className="m-queue__detail">
      <strong>{title}</strong>
      <small>
        <bdi title={thread.cwd}>{project}</bdi>
        {thread.branch && <><Icon name="branch" size={13} /><bdi>{thread.branch}</bdi></>}
      </small>
    </div>
    {verification ? <Badge tone={verification.tone}>{verification.label}</Badge> :
      pending ? <Badge tone="accent">{en ? 'Needs review' : '待审查'}</Badge> :
      <ThreadStatusBadge status={thread.status} reason={thread.statusReason} />}
    <span className="m-queue__open">{en ? 'View changes' : '查看差异'}<Icon name="right" size={15} /></span>
  </Link>;
}

// 回到列表时保留筛选词，只在本标签的同一连接里复用，不写入地址栏或本地存储。
const filters = new WeakMap<ReturnType<typeof useTransport>, string>();

export default function ReviewQueuePage() {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const [query, setQuery] = useState(() => filters.get(transport) ?? '');
  const filter = (value: string) => {
    setQuery(value);
    if (value) filters.set(transport, value);
    else filters.delete(transport);
  };
  const list = useThreadDirectory();
  const supported = useTransportSupports('inbox.list');
  // 以当前环境的可见审查待办为准。已完成的线程也可能仍在等审查，审批和提问则不属于这个分组。
  const inbox = useTransportCall('inbox.list', {}, [], supported);
  const refresh = () => { list.reload(); if (supported) inbox.reload(); };
  const reload = useDebouncedCallback(inbox.reload, 240);
  useTransportEvents(event => {
    if (supported && (event.type === 'inbox.changed' || event.type === 'thread.changed')) reload();
  });
  const needle = query.trim().toLowerCase();
  const threads = list.data?.threads.filter(t => [t.title,t.projectTitle,t.cwd,t.branch].join(' ').toLowerCase().includes(needle)) ?? [];
  const reviews = new Set(inbox.data?.items.filter(item => item.kind === 'review').map(item => item.threadId));
  const pending = (t: ThreadSummary) => supported ? reviews.has(t.id) : t.status === 'ready' || t.status === 'readyUnverified';
  const groups = [threads.filter(pending), threads.filter(t => !pending(t))];
  const offline = useOfflineReviews();
  if (offline) return <OfflineReviews reviews={offline} />;
  const search = en ? 'Search project, thread, folder or branch' : '搜索项目、线程、目录或分支';
  return <section className="m-page m-review m-queue m-manage">
    <header className="m-page-head">
      <h1>{en ? 'Code review' : '代码审查'}</h1>
      <div className="m-page-head__side">
        <Button onClick={refresh} disabled={list.refreshing || (supported && inbox.refreshing)}>{en ? 'Refresh' : '刷新'}</Button>
      </div>
    </header>
    <label className="m-queue__search">
      <Icon name="search" size={17} />
      <Input type="search" aria-label={search} value={query} onChange={e => filter(e.target.value)}
        placeholder={en ? 'Filter by project or thread' : '搜索项目、线程、目录或分支'} />
    </label>
    {list.error && <p role="alert">{list.error.message}</p>}
    {supported && inbox.error && <p role="status" className="m-form__hint">
      {en ? 'Review status unavailable. Showing all threads.' : '暂时无法获取待审查状态，以下显示全部线程。'}
    </p>}
    {list.loading && <p role="status">{en ? 'Loading…' : '正在加载…'}</p>}
    {list.data && !threads.length && <EmptyState
      title={<><Icon name="review" size={29} />{needle ? (en ? 'No matches' : '没有匹配的线程') : (en ? 'No threads yet' : '还没有可审查的线程')}</>}
      description={needle ? (en ? 'Try a different project or branch.' : '换个项目名或分支名试试。')
        : (en ? 'Open a project thread to see its changes here.' : '项目线程中的文件变更可以在这里查看、批注和暂存。')}
      action={needle ? <Button onClick={() => filter('')}>{en ? 'Clear search' : '清空搜索'}</Button> :
        <Link className="m-action-link" to="/threads">{en ? 'All threads' : '全部线程'}</Link>} />}
    {groups.map((group, i) => group.length > 0 && <section key={i} data-queue={i === 0 ? 'pending' : 'other'}>
      <h2>{i === 0 ? (en ? 'Needs review' : '待审查') : groups[0]?.length
        ? (en ? 'Other threads' : '其他线程') : (en ? 'All threads' : '全部线程')} <span>{group.length}</span></h2>
      {group.map(thread => <ReviewRow key={thread.id} thread={thread} pending={i === 0} />)}
    </section>)}
  </section>;
}
