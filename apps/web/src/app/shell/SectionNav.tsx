import { Fragment, createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useLocale } from '../../lib/i18n/index.ts';
import { navigate, useLocation } from '../../lib/router.ts';
import { sectionKey, settingsSearchActive } from '../../lib/section-focus.ts';
import { Icon, type Glyph } from './Icon.tsx';
import './SectionNav.css';

const icons: Record<string, Glyph> = {
  pairing: 'plus', pending: 'clock', devices: 'monitor', sessions: 'panelRight', guests: 'lock',
  appearance: 'palette', chat: 'chat', diff: 'review', keys: 'keyboard', find: 'search', browser: 'globe',
  terminal: 'terminal', sidebar: 'folder', hosts: 'branch', about: 'help',
  device: 'settings', routes: 'branch', providers: 'terminal', instances: 'folder', bots: 'chat', triggers: 'clock', environment: 'sliders',
  network: 'panelRight', notices: 'bell', privacy: 'lock', connection: 'monitor', agents: 'terminal',
  stages: 'check', errors: 'help', activity: 'clock', usage: 'chart', export: 'file',
};

type Destination = [key: string, title: string, count?: number];
const Selection = createContext('');

export function useActiveSection() { return useContext(Selection); }

/** 普通面板保留未提交的输入。凭据面板切出后销毁，避免隐藏控件继续持有密钥。 */
export function SectionPanel({ name, children, defer = false, dispose = false }: { name: string; children: ReactNode; defer?: boolean; dispose?: boolean }) {
  const open = useContext(Selection) === name;
  const [visited, setVisited] = useState(!defer);
  useEffect(() => { if (open && !visited) setVisited(true); }, [open, visited]);
  return <div className="m-indexed__panel" id={'panel-' + name} hidden={!open}>
    {(open || (!dispose && visited)) && children}
  </div>;
}

interface Props {
  items: (Destination | false | null | undefined)[];
  related?: ReactNode;
  groups?: Record<string, string>;
  children: ReactNode;
  loading?: boolean;
  ready?: boolean;
}

function focusHeading(body: HTMLElement) {
  const target = body.querySelector<HTMLElement>('.m-indexed__panel:not([hidden]) h2[data-section]');
  if (!target) return false;
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'start' });
  return true;
}

/** 点击目录切换面板。异步内容、滚动和输入焦点都不能修改用户选择。 */
export function SectionNav({ items, children, related, loading, ready, groups }: Props) {
  const en = useLocale() === 'en';
  const { path, query } = useLocation();
  const nav = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const sections = items.filter((item): item is Destination => !!item);
  const first = sections[0]?.[0] ?? '';
  const request = query.get('section');
  const key = sectionKey(request) || query.get('panel') || first;
  const chosen = sections.find(item => item[0] === key);
  const active = chosen?.[0];
  const previous = useRef<string | null>(null);
  const [past, setPast] = useState(false);

  useLayoutEffect(() => {
    if (!active) return;
    const outline = nav.current;
    const here = outline?.querySelector<HTMLElement>('[aria-current]');
    if (outline && here && outline.scrollHeight > outline.clientHeight) {
      const row = here.getBoundingClientRect();
      const box = outline.getBoundingClientRect();
      if (row.top < box.top || row.bottom > box.bottom) {
        outline.scrollTop += row.top - box.top - (outline.clientHeight - row.height) / 2;
      }
    }
    const changed = previous.current !== active;
    const initial = previous.current === null;
    previous.current = active;
    // 带 section 的原有命令会自行聚焦到具体控件，消费后保留 panel。
    if (request || !changed || initial && !query.has('panel') || settingsSearchActive()) return;
    if (body.current && !focusHeading(body.current) && loading) previous.current = null;
  }, [active, request, query, loading]);

  useEffect(() => {
    const el = nav.current;
    if (!el) return;
    const update = () => setPast(el.getBoundingClientRect().bottom <= (innerWidth <= 760 ? 54 : 0));
    const size = new ResizeObserver(update);
    size.observe(el);
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      size.disconnect();
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  const select = (name: string) => {
    if (name === active && body.current) { focusHeading(body.current); return; }
    const next = new URLSearchParams(query);
    next.delete('section');
    next.delete('setting');
    next.delete('search');
    next.delete('agent');
    next.set('panel', name);
    navigate(path + '?' + next);
  };
  const label = en ? 'Sections' : '分区';
  return <>
    <aside className="m-indexed__outline" ref={nav}>
      {related && <div className="m-indexed__related">{related}</div>}
      <nav className="m-section-nav" aria-label={label}>
        {sections.map(([name, title, count]) => <Fragment key={name}>
          {groups?.[name] && <span className="m-section-nav__group">{groups[name]}</span>}
          <button type="button" data-dest={name}
          aria-current={active === name ? 'page' : undefined} aria-controls={'panel-' + name} onClick={() => select(name)}>
          <Icon name={icons[name] ?? 'right'} size={16} /><span>{title}</span>
          {!!count && <strong className="m-section-nav__count">{count}</strong>}
        </button></Fragment>)}
      </nav>
    </aside>
    {past && sections.length > 1 && <button type="button" className="m-indexed__back" onClick={() => {
      window.scrollTo(0, 0);
      nav.current?.querySelector<HTMLElement>('[aria-current]')?.focus({ preventScroll: true });
    }}><span>{chosen?.[1]}</span>{en ? 'All sections' : '全部分区'}<Icon name="up" size={14} /></button>}
    <div className="m-indexed__body" ref={body} data-current-panel={active} data-settings-ready={ready}>
      {!active && (loading ? <p role="status">{en ? 'Loading…' : '正在加载…'}</p> :
        <div className="m-indexed__unavailable">
          <p role="status">{en ? 'This section is unavailable on this device or connection.' : '当前设备或连接暂时无法使用该分区。'}</p>
          {first && <button type="button" className="m-action-link" onClick={() => select(first)}>{sections[0]![1]}</button>}
        </div>)}
      <Selection.Provider value={active ?? ''}>{children}</Selection.Provider>
    </div>
  </>;
}
