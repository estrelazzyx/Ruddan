import { desktopBridge, desktopPermission, type DesktopBridge } from './desktop.ts';
import { useTransport } from '../../app/transport.tsx';
import { PushControls } from './PushControls.tsx';
import { PUSH_CHANGE } from './push.ts';
import './notifications.css';
/**
 * 「通知」分组（FR-NTF-01、06、08）：总开关、按类型开关、隐私模式、免打扰时段，外加浏览器自己的通知许可。
 * 设置是环境级的，从设置页共用的一份状态里读写（见 features/settings/save.tsx）。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useId, useEffect, useState, type JSX } from 'react';
import { Badge, Button, Input, Switch } from '@marina/ui';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import type { EnvironmentSettingsPatch, NotificationKind, TransportError } from '../../lib/transport.ts';
import { FailureNotice, SettingRow, rowSelectProps } from '../settings/Row.tsx';
import { notificationMessages } from './messages.ts';
import { useSettings } from '../settings/save.tsx';

const KINDS: readonly NotificationKind[] = ['approval', 'question', 'ready', 'failed', 'quota'];
const KIND_LABEL: Record<NotificationKind, 'kindApproval' | 'kindQuestion' | 'kindReady' | 'kindFailed' | 'kindQuota'> = {
  approval: 'kindApproval',
  question: 'kindQuestion',
  ready: 'kindReady',
  failed: 'kindFailed',
  quota: 'kindQuota',
};

export function NotificationSettings(): JSX.Element | null {
  const t = useT();
  const en = useLocale() === 'en';
  const desktop = desktopBridge();
  const heading = useId();
  const kindsHeading = useId();
  const api = useSettings();
  const current = api.settings;
  const transport = useTransport();
  const [failure, setFailure] = useState<TransportError | null>(null);

  if (!current) return null;
  const disabled = api.busy || !transport.supports('settings.update');
  const quiet = current.notifications.quietHours;

  // 只提交人刚刚改动的那一项，保留其他设备上更新的隐私、事件类型和免打扰设置。
  const notify = async (notifications: NonNullable<EnvironmentSettingsPatch['notifications']>): Promise<void> => {
    setFailure(null);
    const issue = await api.save({ notifications });
    if (issue) setFailure(issue);
  };

  return (
    <section className="m-settings__group" aria-labelledby={heading} aria-busy={disabled}>
      <h2 data-section="notices" id={heading}>{en ? 'Delivery rules' : '提醒规则'}</h2>
      <Switch
        checked={current.notifications.enabled}
        disabled={disabled}
        onChange={(checked) => notify({ enabled: checked })}
        label={t(notificationMessages, 'enabled')}
        description={t(notificationMessages, 'enabledHint')}
      />

      <div className="m-set-list" role="group" aria-labelledby={kindsHeading}>
        <span className="m-set-list__label" id={kindsHeading}>
          {t(notificationMessages, 'kindsLabel')}
        </span>
        {KINDS.map((kind) => (
          <Switch
            key={kind}
            checked={current.notifications.enabled && current.notifications.kinds[kind]}
            disabled={disabled || !current.notifications.enabled}
            onChange={(checked) => notify({ kinds: { [kind]: checked } })}
            label={t(notificationMessages, KIND_LABEL[kind])}
          />
        ))}
      </div>

      <Switch
        checked={current.notifications.privacyMode}
        disabled={disabled}
        onChange={(checked) => notify({ privacyMode: checked })}
        label={t(notificationMessages, 'privacyMode')}
        description={t(notificationMessages, 'privacyHint')}
      />

      <Switch
        checked={quiet.enabled}
        disabled={disabled || !current.notifications.enabled}
        onChange={(checked) => notify({ quietHours: { enabled: checked } })}
        label={t(notificationMessages, 'quietHours')}
        description={t(notificationMessages, 'quietHint')}
      />
      {quiet.enabled ? (
        <div className="m-set-inline">
          <label className="m-set-inline__field">
            <span className="m-form__label">{t(notificationMessages, 'quietStart')}</span>
            <Input
              type="time"
              disabled={disabled}
              value={quiet.start}
              onChange={(event) => {
                if (/^([01]\d|2[0-3]):[0-5]\d$/.test(event.target.value)) void notify({ quietHours: { start: event.target.value } });
              }}
            />
          </label>
          <label className="m-set-inline__field">
            <span className="m-form__label">{t(notificationMessages, 'quietEnd')}</span>
            <Input
              type="time"
              disabled={disabled}
              value={quiet.end}
              onChange={(event) => {
                if (/^([01]\d|2[0-3]):[0-5]\d$/.test(event.target.value)) void notify({ quietHours: { end: event.target.value } });
              }}
            />
          </label>
        </div>
      ) : null}

      {desktop ? <DesktopPermission bridge={desktop} /> : <BrowserPermission />}
      {transport.supports('push.status') && <PushControls enabled={current.notifications.enabled} />}
      <FailureNotice error={failure} label={t(notificationMessages, 'saveFailed')} />
      <p className="m-form__hint">{t(notificationMessages, 'note')}</p>
    </section>
  );
}

/** 浏览器自己的通知许可：属于这台设备，由浏览器保管，不经过服务端。 */
export function BrowserPermission(): JSX.Element | null {
  const t = useT();
  const supported = typeof Notification !== 'undefined';
  const [state, setState] = useState<NotificationPermission | null>(supported ? Notification.permission : null);
  useEffect(() => {
    const sync = () => { if (supported) setState(Notification.permission); };
    window.addEventListener(PUSH_CHANGE, sync);
    window.addEventListener('focus', sync);
    return () => { window.removeEventListener(PUSH_CHANGE, sync); window.removeEventListener('focus', sync); };
  }, [supported]);
  if (!supported || state === null) return null;

  return (
    <SettingRow
      label={t(notificationMessages, 'browserAsk')}
      hint={t(notificationMessages, state === 'denied' ? 'browserDenied' : 'browserAskHint')}
    >
      {() =>
        state === 'granted' ? (
          <Badge tone="success">{t(notificationMessages, 'browserAllowed')}</Badge>
        ) : state === 'denied' ? (
          <Badge tone="neutral">{t(notificationMessages, 'browserBlocked')}</Badge>
        ) : (
          <Button size="sm" onClick={() => void Notification.requestPermission().then(setState)}>
            {t(notificationMessages, 'browserAsk')}
          </Button>
        )
      }
    </SettingRow>
  );
}

function DesktopPermission({ bridge }: { bridge: DesktopBridge }) {
  const en = useLocale() === 'en';
  const [state, setState] = useState<NotificationPermission | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const refresh = () => {
      if (busy) return;
      void desktopPermission(bridge).then(value => {
        if (live) { setState(value); setFailed(false); }
      }, () => { if (live) setFailed(true); });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => { live = false; window.removeEventListener('focus', refresh); };
  }, [bridge, busy]);
  const request = async () => {
    setBusy(true);
    try { setState(await desktopPermission(bridge, true)); setFailed(false); }
    catch { setFailed(true); }
    finally { setBusy(false); }
  };
  const hint = state === 'denied'
    ? (en ? 'Allow Ruddan in System Settings → Notifications.' : '请在系统设置 → 通知中允许 Ruddan 发送通知。')
    : (en ? 'Receive alerts while the Ruddan window is in the background.' : 'Ruddan 窗口在后台时，通过 macOS 提醒你。');
  return <SettingRow label={en ? 'macOS notifications' : 'macOS 系统通知'} hint={hint}>
    {() => failed ? <small role="alert">{en ? 'Could not read notification permissions.' : '无法读取系统通知权限。'}</small>
      : state === 'granted' ? <Badge tone="success">{en ? 'Allowed' : '已允许'}</Badge>
      : state === 'denied' ? <Badge tone="neutral">{en ? 'Blocked' : '未允许'}</Badge>
      : <Button size="sm" disabled={!state || busy} onClick={() => void request()}>{en ? 'Allow alerts' : '允许系统通知'}</Button>}
  </SettingRow>;
}
