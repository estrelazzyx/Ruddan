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
import { useId, useEffect, useState, useCallback, useRef, type JSX } from 'react';
import { Link, useLocation } from '../../lib/router.ts';
import { useDeviceSettings } from '../../lib/deviceSettings.ts';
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
      {desktop && <DesktopPermission bridge={desktop} enabled={current.notifications.enabled} />}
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

      {!desktop && <BrowserPermission />}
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

function DesktopPermission({ bridge, enabled }: { bridge: DesktopBridge; enabled: boolean }) {
  const en = useLocale() === 'en';
  const local = useDeviceSettings();
  const { query } = useLocation();
  const focus = query.get('focus') === 'desktop';
  const [state, setState] = useState<NotificationPermission | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  const checking = useRef(false);
  const read = useCallback(async (request: boolean) => {
    if (checking.current) return;
    const attempt = ++sequence.current;
    checking.current = request;
    if (request) setBusy(true);
    try {
      const next = await desktopPermission(bridge, request);
      if (attempt === sequence.current) { setState(next); setFailed(false); }
    } catch {
      if (attempt === sequence.current) setFailed(true);
    } finally {
      if (attempt === sequence.current) {
        checking.current = false;
        setBusy(false);
      }
    }
  }, [bridge]);
  useEffect(() => {
    const refresh = () => void read(false);
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      ++sequence.current;
      checking.current = false;
      window.removeEventListener('focus', refresh);
    };
  }, [read]);
  const ready = !!state || failed;
  useEffect(() => {
    if (!focus || !ready) return;
    const row = document.querySelector<HTMLElement>('[data-setting="desktopAlerts"]');
    if (!row) return;
    row.tabIndex = -1;
    row.dataset.located = '';
    (row.querySelector<HTMLElement>('button:enabled') ?? row).focus({ preventScroll: true });
    row.scrollIntoView({ block: 'center', behavior: 'instant' });
    return () => { delete row.dataset.located; };
  }, [focus, ready]);

  const hint = state === 'denied'
    ? (en ? 'Allow Ruddan in System Settings → Notifications.' : '请在「系统设置 → 通知」中允许 Ruddan 发送通知。')
    : (en ? 'Get alerts while Ruddan is open in the background. Click an alert to return to the relevant item.'
      : 'Ruddan 在后台运行时显示提醒。点通知可回到对应的对话或待办。');
  return <>
    <SettingRow setting="desktopAlerts" label={en ? 'macOS notifications' : 'macOS 系统通知'} hint={hint}>
      {id => failed ? <>
        <small role="alert">{en ? 'Could not read permissions.' : '无法读取通知权限。'}</small>
        <Button size="sm" onClick={() => void read(false)}>{en ? 'Retry' : '重试'}</Button>
      </> : state === 'granted' ? <Badge tone="success">{en ? 'Allowed' : '已允许'}</Badge>
        : state === 'denied' ? <Badge tone="neutral">{en ? 'Blocked' : '未允许'}</Badge>
        : <Button size="sm" data-desktop-alerts disabled={!state || busy} aria-describedby={id + '-hint'}
          onClick={event => { if (event.isTrusted) void read(true); }}>{en ? 'Allow alerts' : '允许系统通知'}</Button>}
    </SettingRow>
    {state === 'granted' && !enabled && <p className="m-form__hint">
      {en ? 'Notifications are off on this host. Turn on the switch below to receive alerts.' : '主机提醒已关闭。打开下方总开关后才能收到提醒。'}
    </p>}
    {state === 'granted' && (local.pageNotifications !== 'follow' || local.pageQuietHours.enabled) && <p className="m-form__hint">
      {local.pageNotifications === 'off' ? (en ? 'Background alerts are off on this Mac.' : '这台 Mac 的后台提醒已关闭。')
        : local.pageNotifications === 'silent' ? (en ? 'Background alerts are silent on this Mac.' : '这台 Mac 已将后台提醒设为静音。')
        : (en ? 'Quiet hours are set on this Mac.' : '这台 Mac 设置了免打扰时段。')}{' '}
      <Link to="/settings?panel=device&setting=pageAlerts">{en ? 'Device settings' : '调整本机提醒'}</Link>
    </p>}
  </>;
}
