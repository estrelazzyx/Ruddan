import { Icon } from '../../app/shell/Icon.tsx';
import { useTransport } from '../../app/transport.tsx';
import { TransportProviderContext } from '../../app/transportContext.ts';
import { useInboxEnvironments } from '../inbox/InboxEnvironments.tsx';
import { NoticeHistory } from './NoticeHistory.tsx';
import { queueHint } from './policy.ts';
/**
 * 「通知」页（FR-NTF-01、06、08、09）：优先显示主机的持久通知记录，旧版主机使用本地提醒，
 * 设置单独读取当前主机的规则，带有来源参数的通知仍按原有范围定位。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useId, type JSX } from 'react';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { Link, useLocation } from '../../lib/router.ts';
import { formatRelativeTime } from '../threads/shared/format.ts';
import { useNow } from '../threads/shared/hooks.ts';
import '../settings/settings.css';
import { useNoticeLog } from './log.ts';
import { notificationMessages } from './messages.ts';
import './notifications.css';

export default function NotificationCenter(): JSX.Element {
  const t = useT();
  const locale = useLocale();
  const now = useNow(30_000);
  const heading = useId();
  const log = useNoticeLog();
  const history = useTransport().supports('notification.list');
  const links = useInboxEnvironments();
  const { query } = useLocation();
  const env = query.get('env');
  const source = query.get('source');
  const hint = queueHint(query);
  const en = locale === 'en';
  const fields = ['after', 'kind', 'count', 'offsets'];
  const invalid = (!hint && fields.some(key => query.has(key))) || (env !== null && source !== null) ||
    [...fields, 'env', 'source'].some(key => query.getAll(key).length > 1);
  if (invalid) {
    return <div className="m-page m-settings">
      <header className="m-page-head"><h1>{t(notificationMessages, 'title')}</h1></header>
      <p role="status">{en ? 'This notification link is invalid.' : '这条通知链接无效。'}</p>
      <Link to="/notifications">{en ? 'All notification history' : '全部环境的通知记录'}</Link>
    </div>;
  }
  const scoped = source !== null || env !== null || hint !== null;
  const root = source === null && (env === null || env === links?.directory.rootId);
  const hosts = (links?.hosts ?? []).filter(h => (!hint || source !== null || env !== null) && (env === null || env === h.id) &&
    (source === null || source === h.noticeKey));

  return (
      <div className="m-page m-settings m-manage m-notices">
        <header className="m-page-head">
          <h1>{en ? 'Notifications' : '通知记录'}</h1>
          {!scoped && <Link className="m-action-link" to="/settings/notifications">
            <Icon name="sliders" size={15} />{en ? 'Preferences' : '通知设置'}
          </Link>}
        </header>

        {scoped && <Link to="/notifications">{en ? 'All notification history' : '全部环境的通知记录'}</Link>}
        {!root && !hosts.length && <p role="status">{links?.loading
          ? (en ? 'Connecting to the source…' : '正在连接来源环境…')
          : (en ? 'The source environment is unavailable.' : '通知来源环境不可用。')}</p>}
        {root && (history ? <NoticeHistory key={query.toString()} hint={hint} environmentId={links?.directory.rootId}
          label={hosts.length ? location.host : undefined} /> : <section className="m-settings__group" aria-labelledby={heading}>
          <h2 id={heading}>{t(notificationMessages, 'centerTitle')}</h2>
          <p className="m-form__hint">{t(notificationMessages, 'centerHint')}</p>
          {log.length === 0 ? (
            <p className="m-form__hint">{t(notificationMessages, 'centerEmpty')}</p>
          ) : (
            <ul className="m-notice-log">
              {[...log].reverse().map((entry) => (
                <li key={entry.id}>
                  <Link to={entry.path} className="m-notice-log__item">
                    <span>
                      {entry.title}
                      {entry.count > 1 ? ` · ${entry.count}` : ''}
                    </span>
                    <time>{formatRelativeTime(entry.at, now, locale)}</time>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>)}
        {hosts.map(host => {
          const label = host.name + ' · ' + new URL(host.url).host;
          if (!host.transport.session || !host.transport.supports('notification.list') ||
            (host.state !== 'online' && host.state !== 'offline')) {
            return <p key={host.id} className="m-host-notice" role="status"><bdi>{label}</bdi> · {host.state === 'connecting'
              ? (en ? 'Connecting…' : '正在连接…') : host.state === 'offline' ? (en ? 'Offline' : '已离线') :
                (en ? 'Notification history unavailable' : '无法读取通知记录')}</p>;
          }
          return <TransportProviderContext.Provider key={host.noticeKey} value={host.transport}>
            <NoticeHistory key={query.toString()} environmentId={host.id} label={label} hint={hint} />
          </TransportProviderContext.Provider>;
        })}


      </div>
  );
}
