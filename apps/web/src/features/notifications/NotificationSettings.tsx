import { Button } from '@marina/ui';
import { Icon } from '../../app/shell/Icon.tsx';
import { useTransportStatus } from '../../app/transport.tsx';
import { Link } from '../../lib/router.ts';
import { useInboxEnvironments } from '../inbox/InboxEnvironments.tsx';
import { SettingsLoadNotice, SettingsSaveProvider } from '../settings/save.tsx';
import { useLocale } from '../../lib/i18n/index.ts';
import { useLazyComponent } from '../../lib/useLazyComponent.ts';

const loadOptions = () => import('./NotificationOptions.tsx').then(module => module.NotificationSettings);

export function NotificationLoadError({ retry }: { retry: () => void }) {
  const en = useLocale() === 'en';
  return <div role="alert" className="m-error">
    {en ? 'Could not load notifications. Check your connection and try again.' : '通知未能加载。请检查网络连接后重试。'}{' '}
    <Button data-notice-retry onClick={retry}>{en ? 'Retry' : '重试'}</Button>
  </div>;
}

/** 设置目录、铃铛和搜索都指向同一份主机规则。浏览通知记录时无需加载规则。 */
export function NotificationSettingsPage() {
  const en = useLocale() === 'en';
  const online = useTransportStatus() === 'online';
  const links = useInboxEnvironments();
  return <div className="m-page m-settings m-manage m-notices">
    <Link className="m-jump-back" to="/settings"><Icon name="back" size={15} />{en ? 'Settings' : '返回设置'}</Link>
    <header className="m-page-head">
      <h1>{en ? 'Notification settings' : '通知设置'}</h1>
      <Link className="m-action-link" to="/notifications"><Icon name="bell" size={15} />{en ? 'History' : '通知记录'}</Link>
    </header>
    {online ? <SettingsSaveProvider>
      {!!links?.hosts.length && <p className="m-form__hint">{en ? 'Settings apply to' : '以下设置只适用于'} <bdi>{location.host}</bdi></p>}
      <SettingsLoadNotice />
      <Options />
    </SettingsSaveProvider> : <p role="status">{en ? 'Reconnect to edit notification settings.' : '重新连接后可查看和修改通知设置。'}</p>}
  </div>;
}

function Options() {
  const en = useLocale() === 'en';
  const { Component, failed, retry } = useLazyComponent(loadOptions);
  if (Component) return <Component />;
  if (failed) return <NotificationLoadError retry={retry} />;
  return <p role="status">{en ? 'Loading notification settings…' : '正在加载通知设置…'}</p>;
}
