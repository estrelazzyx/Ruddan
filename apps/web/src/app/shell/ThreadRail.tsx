import { useEffect, useMemo, useRef, useState } from 'react';
import type { ThreadSummary } from '@marina/contracts';
import { useLocale } from '../../lib/i18n/index.ts';
import { openChatLink } from '../../features/threads/new/chat-entry.ts';
import { useDeviceSettings } from '../../lib/deviceSettings.ts';
import { chatLink, chatTree, type ChildOpen } from '../../features/threads/shared/family.ts';
import { useLocation, Link } from '../../lib/router.ts';
import { activity, chatOrder } from '../../features/threads/shared/activity.ts';
import { useThreadDirectory } from '../../features/threads/shared/useThreadDirectory.ts';
import { useNow } from '../../features/threads/shared/hooks.ts';
import { compactAge } from '../../features/threads/shared/format.ts';
import { checkState } from '../../features/threads/shared/verification.ts';
import { AgentMark, Icon, ProjectMark } from './Icon.tsx';

import { projectGroups, toggle, type ProjectGroup, type RailView } from '../../features/settings/sidebar/preferences.ts';
import { useSidebar } from '../../features/settings/sidebar/useSidebar.ts';
import './ThreadRail.css';

function stateLabel(item: ThreadSummary, en: boolean) {
  if (item.statusReason === 'checkpoint-failed') return en ? 'Save pending' : '待补存';
  if (item.status === 'failed') return en ? 'Failed' : '失败';
  if (item.openInboxCount) return en ? 'Needs you' : '待处理';
  if (item.status === 'waiting') return en ? 'Waiting' : '等待中';
  if (item.status === 'running' || item.statusReason === 'background:running') return en ? 'Working' : '执行中';
  if (item.status === 'readyUnverified') return en ? 'Check' : '需核对';
  if (item.status === 'ready' || item.statusReason === 'turn:completed') return en ? 'Done' : '回合结束';
  return null;
}

export function RailRow({ item, active, now, grouped, branch, depth = 0, selected, childOpen }: {
  childOpen: ChildOpen; selected?: boolean; depth?: number; item: ThreadSummary; active: boolean; now: number; grouped?: boolean; branch?: boolean }) {
  const en = useLocale() === 'en';
  const to = chatLink(item, childOpen);
  const child = item.delegatedFrom ? <span className="m-rail-child" data-rail-child="">{en ? 'Child' : '子对话'}{item.taskNumber && ' #' + item.taskNumber}</span>
    : item.childCount ? <span className="m-rail-parent" data-rail-parent="">{en ? 'Parent' : '主对话'}</span> : null;
  const family = { 'data-depth': Math.min(depth, 2), 'data-child-active': selected || undefined };
  const name = item.projectTitle || (en ? 'No project' : '临时对话');
  const agent = item.provider.label || item.driverId;
  const detail = item.branch || item.environmentName;
  const check = checkState(item.statusReason, en);
  const label = check?.label ?? stateLabel(item, en);
  const info = [name, item.parentTitle && (en ? 'Parent · ' : '主对话 · ') + item.parentTitle, item.title, detail, agent, label].filter(Boolean).join(' · ');
  if (grouped) return <Link to={to} {...family} className="m-rail-item m-rail-entry" title={info}
    aria-current={active ? 'page' : undefined} data-status={item.openInboxCount ? 'request' : item.status} data-verification={check?.status}>
    {item.isPinned ? <Icon name="pinned" size={13} /> : <AgentMark id={item.driverId} size={14} />}
    <span className="m-rail-entry__title">{child}{item.title}
      {branch && item.branch && <span className="m-rail-branch" title={item.branch}>
        <Icon name={item.workspace === 'worktree' ? 'folder' : 'branch'} size={12} />{item.branch}
      </span>}
    </span>
    {label ? <small>{label}</small>
      : <time dateTime={new Date(item.updatedAt).toISOString()}>{compactAge(item.updatedAt, now, en)}</time>}
  </Link>;
  return <Link to={to} {...family} className="m-rail-item" aria-current={active ? 'page' : undefined}
    data-status={item.openInboxCount ? 'request' : item.status} data-verification={check?.status}
    title={info}>
    <span className="m-rail-item__top">
      <ProjectMark title={item.projectTitle} />
      <span>{name}</span>
      {item.isPinned && <Icon name="pinned" size={12} />}
      {label ? <small className="m-rail-item__state">{label}</small>
      : <time dateTime={new Date(item.updatedAt).toISOString()}>{compactAge(item.updatedAt, now, en)}</time>}
    </span>
    <span className="m-rail-item__title">{child}{item.title}</span>
    <span className="m-rail-item__meta">
      {item.branch && <Icon name={item.workspace === 'worktree' ? 'folder' : 'branch'} size={12} />}
      <span>{detail}</span>
      <span title={agent}><AgentMark id={item.driverId} size={14} /></span>
    </span>
  </Link>;
}

type GroupControls = { group: ProjectGroup; sidebar: ReturnType<typeof useSidebar> };

function Summary({ items, en }: { items: ThreadSummary[]; en: boolean }) {
  let waiting = 0, busy = 0;
  for (const item of items) {
    const state = activity(item);
    if (state === 'needsAction') waiting++;
    if (state === 'working') busy++;
  }
  if (!waiting && !busy) return null;
  return <span className="m-rail-summary">
    {waiting > 0 && <span>{en ? waiting + ' need you' : '待处理 ' + waiting}</span>}
    {busy > 0 && <span>{en ? busy + ' active' : '进行中 ' + busy}</span>}
  </span>;
}

function RailSection({ title, items, current, now, controls, canCreate, childOpen }: {
  childOpen: ChildOpen;
  title?: string; items: ThreadSummary[]; current?: string; now: number; controls?: GroupControls; canCreate?: boolean;
}) {
  const { group, sidebar } = controls ?? {};
  const prefs = sidebar?.prefs;
  const [open, setOpen] = useState(true);
  const expanded = group && prefs ? !prefs.closed.includes(group.key) : open;
  const [extra, setExtra] = useState(0);
  const limit = prefs?.limit ?? 30;
  const tree = useMemo(() => chatTree(items), [items]);
  const child = useLocation().query.get('child');
  const index = Math.max(tree.findIndex(r => r.item.id === current),
    child ? tree.findIndex(r => r.item.id === child && r.item.delegatedFrom === current) : -1);
  const count = Math.max(limit + extra, index + 1);
  const en = useLocale() === 'en';
  useEffect(() => {
    if (index < 0) return;
    if (group && sidebar && !expanded) sidebar.update({ closed: toggle(sidebar.prefs.closed, group.key) });
    else setOpen(true);
  }, [index >= 0, current]);
  if (!items.length) return null;
  const project = items[0]!;
  const newChat = en ? 'New chat in ' + title : '在「' + title + '」新建对话';
  const pin = en ? (group?.pinned ? 'Unpin ' : 'Pin ') + title : (group?.pinned ? '取消置顶「' : '置顶「') + title + '」';
  return <section className="m-rail__section" data-project={group ? true : undefined}>
    {group && sidebar && prefs ? <>
      <div className="m-rail-group">
        <button type="button" aria-expanded={expanded} title={group.id || title}
          onClick={() => sidebar.update({ closed: toggle(prefs.closed, group.key) })}>
          <Icon name={expanded ? 'down' : 'right'} size={13} />
          <Icon name="folder" size={15} />
          <span>{title}</span>
          {!expanded && <small>{items.length}</small>}
        </button>
        {group.id && <button type="button" className="m-icon-button m-rail-pin" aria-pressed={group.pinned}
          aria-label={pin} title={pin} onClick={() => sidebar.update({ pinned: toggle(prefs.pinned, group.key) })}>
          <Icon name="pinned" filled={group.pinned} size={14} />
        </button>}
        {group.id && canCreate && <Link className="m-icon-button" title={newChat} aria-label={newChat} onClick={openChatLink}
          to={'/threads?new=1&fromThread=' + encodeURIComponent(project.id)}><Icon name="plus" size={15} /></Link>}
      </div>
      {!expanded && prefs.summary && <Summary items={items} en={en} />}
    </> : title && <button className="m-rail__heading" type="button" aria-expanded={expanded} onClick={() => setOpen(!expanded)}>
      <span>{title}</span><span>{items.length}</span><Icon name={expanded ? 'down' : 'right'} size={14} />
    </button>}
    {(!title || expanded) && <>
      {tree.slice(0, count).map(({ item, depth }) => <RailRow childOpen={childOpen} key={item.id} item={item} depth={depth}
        active={current === item.id} selected={child === item.id && item.delegatedFrom === current} now={now}
        grouped={!!group} branch={prefs?.branch} />)}
      {items.length > count && <button className="m-rail__heading" type="button" onClick={() => setExtra(n => n + limit)}>
        {en ? 'Show more' : '查看更多'}<Icon name="down" size={14} />
      </button>}
    </>}
  </section>;
}

/** 同一环境的侧栏和手机项目目录复用已授权的摘要，不因排序、展开而查询主机。 */
export function ProjectGroups({ rows, current, canCreate, now }: {
  rows: readonly ThreadSummary[]; current?: string; canCreate: boolean; now: number;
}) {
  const en = useLocale() === 'en';
  const sidebar = useSidebar();
  const { childOpen } = useDeviceSettings();
  const groups = useMemo(() => projectGroups(rows, sidebar.prefs), [rows, sidebar.prefs]);
  return <>{groups.map(group => <RailSection key={sidebar.id + ':' + group.id} controls={{ group, sidebar }}
    childOpen={childOpen} canCreate={canCreate} current={current} now={now} items={group.items}
    title={group.title || (en ? 'No project' : '临时对话')} />)}</>;
}

/** 侧栏只订阅摘要变化。切页不会重新获取列表，增量消息不会触发查询。 */
export function ThreadRail({ current, view, canCreate }: { current?: string; view: RailView; canCreate: boolean }) {
  const en = useLocale() === 'en';
  const now = useNow();
  const area = useRef<HTMLDivElement>(null);
  const threads = useThreadDirectory();
  const sections = useMemo(() => {
    const rows = (threads.data?.threads ?? []).filter(t => !t.isArchived && !t.sideOf).sort(chatOrder);
    return { rows, attention: rows.filter(t => activity(t) === 'needsAction'),
      working: rows.filter(t => activity(t) === 'working') };
  }, [threads.data]);
  useEffect(() => {
    const target = area.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (target && area.current) {
      const box = area.current.getBoundingClientRect();
      const entry = target.getBoundingClientRect();
      if (entry.top < box.top || entry.bottom > box.bottom) area.current.scrollTop += entry.top - box.top - box.height / 3;
    }
  }, [current, view, threads.loading]);
  const props = { current, now, childOpen: useDeviceSettings().childOpen };
  return <div className="m-rail" ref={area}>
    {threads.error && <button type="button" className="m-rail__heading" onClick={threads.reload}>
      {en ? 'Reload threads' : '重新加载对话'}
    </button>}
    {!threads.loading && !threads.error && !sections.rows.length &&
      <span className="m-rail__empty">{en ? 'No threads yet' : '还没有对话'}</span>}
    {view === 'projects' ? <ProjectGroups {...props} rows={sections.rows} canCreate={canCreate} />
    : view === 'active' ? <>
      <RailSection {...props} items={sections.attention} title={en ? 'Needs you' : '待处理'} />
      <RailSection {...props} items={sections.working} title={en ? 'Working' : '进行中'} />
      {!threads.loading && !threads.error && !!sections.rows.length && !sections.working.length && !sections.attention.length &&
        <span className="m-rail__empty">{en ? 'No active chats' : '暂无活跃对话'}</span>}
    </> : <RailSection {...props} items={sections.rows} />}
  </div>;
}
