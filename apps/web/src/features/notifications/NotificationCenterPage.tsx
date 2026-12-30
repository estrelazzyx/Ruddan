import { useLocale, useT } from '../../lib/i18n/index.ts';
import { Link, useLocation } from '../../lib/router.ts';
import { useLazyComponent } from '../../lib/useLazyComponent.ts';
import { NotificationLoadError, NotificationSettingsPage } from './NotificationSettings.tsx';
import { notificationMessages } from './messages.ts';

const loadCenter = () => import('./NotificationCenter.tsx').then(module => module.default);

export default function NotificationCenterPage() {
  const { path, query } = useLocation();
  // 带来源和批次信息的旧通知链接只能回到对应记录，不能误跳到当前主机的设置。
  const scoped = ['env', 'source', 'after', 'kind', 'count', 'offsets'].some(key => query.has(key));
  return path === '/settings/notifications' && !scoped ? <NotificationSettingsPage /> : <HistoryPage />;
}

function HistoryPage() {
  const en = useLocale() === 'en';
  const t = useT();
  const { Component, failed, retry } = useLazyComponent(loadCenter);
  if (Component) return <Component />;
  if (!failed) return <p role="status">{en ? 'Loading notifications…' : '正在加载通知…'}</p>;
  return <div className="m-page m-settings">
    <header className="m-page-head"><h1>{t(notificationMessages, 'title')}</h1></header>
    <NotificationLoadError retry={retry} />
    <Link to="/inbox">{en ? 'Back to inbox' : '返回收件箱'}</Link>
  </div>;
}
