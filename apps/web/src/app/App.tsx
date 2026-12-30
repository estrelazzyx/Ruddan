/**
 * 应用外壳：提供传输与语言 → 读取设置里的语言和主题 → 按路由渲染页面。
 * 侧边导航、命令面板在 src/app/shell/ 与 src/features/command-palette/ 里完善。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useEffect, useState, type JSX, type ReactNode } from 'react';
import { DockLayout, useProjectLayout } from './shell/dock-layout.ts';
import { ToastProvider } from '@marina/ui';
import { NewThreadSheet } from '../features/threads/new/NewThreadSheet.tsx';
import { CommandPalette, OpenPalette } from '../features/command-palette/Entry.tsx';
import { GuestPage } from '../features/guest/GuestPage.tsx';
import { LocalNotifications } from '../features/notifications/LocalNotifications.tsx';
import { StartPage } from '../features/onboarding/Entry.tsx';
import { InboxDetail } from '../features/inbox/InboxEnvironments.tsx';
import { I18nProvider, useLocale, useT } from '../lib/i18n/index.ts';
import { Link, RouteParamsProvider, useLocation } from '../lib/router.ts';
import { useDeviceSettings } from '../lib/deviceSettings.ts';
import { applyTypography } from '../lib/preferences.ts';
import { useGuestIntent, TransportProvider, useRemoteSession, useTransport } from './transport.tsx';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import { useWorkspaceKeys } from './shell/useWorkspaceKeys.ts';
import { WorkspaceNav } from './shell/WorkspaceNav.tsx';
import { shellMessages } from './messages.ts';
import { HOME_PATH, ROUTES, resolveRoute, routeAvailable } from './routes.tsx';

/** 读取设置并应用语言与主题。读不到时用默认值，不阻塞页面渲染。 */
function Preferences(props: { children: ReactNode }): JSX.Element {
  const prefs = useDeviceSettings();
  const { locale, theme, colorBlindFriendly } = prefs;
  useEffect(() => applyTypography(document.documentElement, prefs), [prefs]);

  useEffect(() => {
    const root = document.documentElement;
    root.lang = locale;
    // 色弱友好时，改动里的增删行改用蓝橙（tokens.css 按这个属性换色）。
    if (colorBlindFriendly) root.dataset.colorblind = 'true';
    else delete root.dataset.colorblind;
  }, [locale, colorBlindFriendly]);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = (): void => {
      const dark = theme === 'dark' || (theme === 'system' && media.matches);
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);

  return (
    <I18nProvider locale={locale}>
      {props.children}
    </I18nProvider>
  );
}

function NotFound(): JSX.Element {
  const t = useT();
  return (
    <div className="m-app__missing">
      <p>{t(shellMessages, 'notFound')}</p>
      <Link to={HOME_PATH}>{t(shellMessages, 'backHome')}</Link>
    </div>
  );
}

function Outlet(): JSX.Element {
  const { path, query } = useLocation();
  const environment = query.get('env');
  const locale = useLocale();
  const route = resolveRoute(path)?.route ?? null;

  // 换页面时回到顶部，不然会停在上一页的滚动位置。
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [path, environment]);

  // 页签标题跟着页面走，也在浏览器历史里认得出来是哪一页。
  useEffect(() => {
    document.title = route ? `${route.title[locale]} · Ruddan` : 'Ruddan';
  }, [route, locale]);

  if (path === '/') return <StartPage />;
  const resolved = resolveRoute(path);
  if (!resolved) return <NotFound />;
  const Page = resolved.route.page;
  return (
    // 某个页面渲染出错时不拖垮整个应用；换到别的页面就自动恢复。
    <ErrorBoundary resetKey={path}>
      <RouteParamsProvider params={resolved.params}>
        {resolved.params.threadId ? <InboxDetail><Page /></InboxDetail> : <Page />}
      </RouteParamsProvider>
    </ErrorBoundary>
  );
}

function Shell(): JSX.Element {
  const { path } = useLocation();
  const { paletteShortcut } = useDeviceSettings();
  const layout = useProjectLayout(path);
  const [collapsed, setCollapsed] = useState(() => {
    try { return window.localStorage.getItem('marina.sidebar.collapsed') === '1'; } catch { return false; }
  });
  const toggle = () => {
    setCollapsed(!collapsed);
    try { window.localStorage.setItem('marina.sidebar.collapsed', collapsed ? '0' : '1'); } catch { /* 仅当前标签页。 */ }
  };
  const transport = useTransport();
  // 连接状况一变就重新渲染：导航里哪些页面可用，取决于服务端公布了哪些方法。
  useRemoteSession();
  // 通过访客链接打开的标签页只有一栏：被分享的那一个线程，只读（FR-RMT-10）。
  const guest = useGuestIntent();
  useWorkspaceKeys(guest);
  const nav = ROUTES.filter((route) => route.inNav && routeAvailable(route, transport));
  const [paletteOpen, setPaletteOpen] = useState(false);
  // 每次打开都换一个新的面板：原生 dialog 的显示与 React 里的状态无论如何都不会对不上。
  const [paletteRound, setPaletteRound] = useState(0);
  const openPalette = (): void => {
    setPaletteRound((round) => round + 1);
    setPaletteOpen(true);
  };
  // Ctrl/Cmd+K 开关命令面板（FR-OPS-03）；再按一次关上。
  useEffect(() => {
    if (guest || !paletteShortcut) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'k') return;
      if (!paletteOpen && document.querySelector('dialog[open]')) return;
      event.preventDefault();
      if (paletteOpen) setPaletteOpen(false);
      else openPalette();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [guest, paletteOpen, paletteShortcut]);

  const route = resolveRoute(path);
  const activePath = route?.route.path ?? null;
  const small = layout.compact ? !layout.peek : collapsed;
  const classes = ['m-app', guest ? 'm-app--guest' : '', !guest && small ? 'm-app--compact' : '',
    !guest && layout.compact && layout.peek ? 'm-app--peek' : '',
    !guest && activePath === '/threads/:threadId' ? 'm-app--conversation' : ''].filter(Boolean);

  return (
    <div className={classes.join(' ')}>
      {!guest && <WorkspaceNav routes={nav} current={route?.params.threadId} activePath={activePath}
        collapsed={small} toggle={layout.compact ? layout.toggle : toggle} paletteShortcut={paletteShortcut} openSearch={openPalette} />}
      <main className="m-app__main">
        {guest ? <GuestPage /> : <OpenPalette.Provider value={openPalette}><DockLayout.Provider value={layout.notify}><Outlet /></DockLayout.Provider></OpenPalette.Provider>}
      </main>
      {/* 页面在后台时用系统通知提醒（FR-NTF）；访客视图只读，不提醒。 */}
      {guest ? null : <LocalNotifications />}
      {!guest && <NewThreadSheet />}
      {guest || !paletteOpen ? null : <CommandPalette key={paletteRound} onClose={() => setPaletteOpen(false)} />}
    </div>
  );
}

export function App(): JSX.Element {
  return (
    <Preferences>
      <TransportProvider>
        <ToastProvider>
          <ErrorBoundary>
            <Shell />
          </ErrorBoundary>
        </ToastProvider>
      </TransportProvider>
    </Preferences>
  );
}

export default App;
