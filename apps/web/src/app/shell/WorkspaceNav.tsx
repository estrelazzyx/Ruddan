import { useEffect, useRef } from 'react';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { Link, useLocation } from '../../lib/router.ts';
import { returnFromHosts } from '../../lib/tools-history.ts';
import { openChatLink } from '../../features/threads/new/chat-entry.ts';
import { usePhoneLayout } from '../../features/threads/shared/hooks.ts';
import { paletteMessages } from '../../features/command-palette/messages.ts';
import { useTransportSupports } from '../transport.tsx';
import { ConnectionStatus } from '../ConnectionStatus.tsx';
import { shellMessages } from '../messages.ts';
import type { AppRoute } from '../routes.tsx';
import { Icon, type Glyph } from './Icon.tsx';
import { ToolsMenu } from './ToolsMenu.tsx';
import { ThreadRail } from './ThreadRail.tsx';
import { useSidebar } from '../../features/settings/sidebar/useSidebar.ts';

const icons: Record<string, Glyph> = {
  '/inbox': 'home', '/threads': 'chat',
  '/notifications': 'bell', '/settings': 'settings',
};
const shortTitles: Record<string, [string, string]> = {
  '/inbox': ['首页', 'Home'], '/threads': ['对话', 'Chats'], '/notifications': ['通知', 'Alerts'],
  '/settings': ['设置', 'Settings'],
};
const commandKey = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';

type Props = {
  routes: AppRoute[];
  current?: string;
  activePath: string | null;
  collapsed: boolean;
  toggle: () => void;
  paletteShortcut: boolean;
  openSearch: () => void;
};

export function WorkspaceNav({ routes, activePath, current, collapsed, toggle, paletteShortcut, openSearch }: Props) {
  const locale = useLocale();
  const en = locale === 'en';
  const t = useT();
  const narrow = usePhoneLayout();
  const { query } = useLocation();
  const { prefs: { view }, update } = useSidebar();
  const filter = useRef<HTMLDetailsElement>(null);
  const canCreate = useTransportSupports('thread.create');
  const canList = useTransportSupports('thread.list');
  const canOpen = useTransportSupports('project.open');
  const active = activePath?.split('/').slice(0, 2).join('/');
  const inThread = activePath === '/threads/:threadId';
  const inChat = narrow && inThread;
  const small = !narrow && collapsed;
  const createLabel = en ? 'New chat' : '新对话';
  const projectLabel = en ? 'Start in a project folder' : '选择项目文件夹';
  const filterLabel = en ? 'Group chats' : '对话分组';
  const layoutLabel = collapsed ? (en ? 'Show sidebar' : '展开侧栏') : (en ? 'Hide sidebar' : '收起侧栏');
  useEffect(() => {
    const close = (event: Event) => {
      if (filter.current?.open && !filter.current.contains(event.target as Node)) filter.current.open = false;
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !filter.current?.open) return;
      filter.current.open = false;
      filter.current.querySelector('summary')?.focus();
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('focusin', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('focusin', close);
      document.removeEventListener('keydown', escape);
    };
  }, []);
  const newThread = canCreate && <Link className="m-icon-button m-app__new" to="/threads?new=1" onClick={openChatLink} title={createLabel} aria-label={createLabel}>
    <Icon name="plus" size={17} />{!small && <span>{createLabel}</span>}
  </Link>;

  const search = <button className="m-app__palette" type="button" title={t(paletteMessages, 'trigger')}
    aria-label={t(paletteMessages, 'trigger')} onClick={openSearch}>
    <Icon name="search" size={narrow ? 19 : 16} />
    {!small && !narrow && <><span>{en ? 'Search' : '搜索'}</span>
      {paletteShortcut && <kbd className="m-app__kbd">{commandKey}K</kbd>}</>}
  </button>;
  if (inChat) return null;
  const links = (paths: string[]) => paths.map(path => {
    const route = routes.find(item => item.path === path);
    if (!route) return null;
    const title = path === '/inbox' ? (en ? 'Home & inbox' : '首页与待办') : route.title[locale];
    const selected = active === path && (!inThread || small);
    return <Link key={route.path} className="m-app__link m-icon-button" to={route.path}
      onClick={path === '/inbox' ? returnFromHosts : undefined}
      title={title} aria-label={title} aria-current={selected ? 'page' : undefined}>
      <Icon name={icons[route.path] ?? 'folder'} size={narrow ? 18 : 16} />
      {!small && (path !== '/notifications' || narrow) && <span>{shortTitles[path]?.[en ? 1 : 0] ?? title}</span>}
    </Link>;
  });
  return <nav className="m-app__nav" aria-label={t(shellMessages, 'navLabel')}>
    <div className="m-app__top">
      {!small && <Link className="m-app__brand" to="/inbox">
        <svg aria-hidden="true" viewBox="0 0 24 24" width="22" height="22" fill="none">
          <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="2.9" />
          <circle cx="18.6" cy="5.4" r="2.35" fill="currentColor" />
        </svg>Ruddan
      </Link>}
      {!small && <ConnectionStatus />}
      {!small && links(['/notifications'])}
      {!narrow && <button className="m-icon-button" type="button" onClick={toggle}
        aria-expanded={!collapsed} title={layoutLabel} aria-label={layoutLabel}><Icon name="panelLeft" /></button>}
      {narrow && search}
    </div>
    {!narrow && <>
      <div className="m-app__tools">
        {newThread}{search}
      </div>
      {!small && canList && activePath !== '/welcome' && activePath !== '/guest' && <div className="m-app__groups">
        <span>{view === 'projects' ? (en ? 'Projects' : '项目') :
          view === 'active' ? (en ? 'Active chats' : '活跃对话') : (en ? 'Recent chats' : '最近对话')}</span>
        <details className="m-app__filter" ref={filter}>
          <summary className="m-icon-button" title={filterLabel} aria-label={filterLabel} data-filtered={view !== 'projects'}>
            <Icon name="filter" />
          </summary>
          <div className="m-flyout">
            {(['recent','projects','active'] as const).map((id,i) =>
              <button key={id} type="button" aria-pressed={view === id} onClick={() => {
                update({ view: id });
                filter.current?.querySelector('summary')?.focus();
                if (filter.current) filter.current.open = false;
              }}>
                {(en ? ['Recent','By project','Active chats'] : ['最近使用','按项目分组','仅看活跃对话'])[i]}
                {view === id && <Icon name="check" size={15} />}
              </button>)}
            {routes.some(route => route.path === '/settings') && <Link className="m-rail-settings" to="/settings?section=sidebar"
              onClick={() => { if (filter.current) filter.current.open = false; }}>
              <Icon name="settings" size={14} />{en ? 'Sidebar settings' : '项目与侧栏设置'}
            </Link>}
          </div>
        </details>
        {canOpen && canCreate && <Link className="m-icon-button" to="/threads?new=1&folder=1" onClick={openChatLink} title={projectLabel} aria-label={projectLabel}>
          <Icon name="folderPlus" />
        </Link>}
      </div>}
      {!small && canList && activePath !== '/welcome' && activePath !== '/guest' &&
        <ThreadRail current={query.has('env') ? undefined : current} view={view} canCreate={canCreate} />}
    </>}
    <div className="m-app__dock">
      <div className="m-app__links">
        {links(['/inbox', '/threads'])}
        {small && links(['/notifications'])}
        <ToolsMenu routes={routes} compact={small} />
        {links(['/settings'])}
      </div>
    </div>
  </nav>;
}
