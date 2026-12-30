import { OfflineSetting } from '../offline/Offline.tsx';
/**
 * 「通用」分组：语言、设备通知和离线阅读（FR-OPS-01）。设备级设置只存在这台设备的浏览器里，
 * 改了立刻生效，不经过服务端。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useId, type JSX } from 'react';
import { Input, Switch } from '@marina/ui';
import { updateDeviceSettings, useDeviceSettings } from '../../lib/deviceSettings.ts';
import { useSectionFocus } from '../../lib/section-focus.ts';
import { useT } from '../../lib/i18n/index.ts';
import { rowSelectProps, SettingRow } from './Row.tsx';
import { settingsMessages } from './messages.ts';

export function ThemePreferences() {
  const t = useT();
  const device = useDeviceSettings();
  return <>
      <SettingRow setting="theme" label={t(settingsMessages, 'theme')}>
        {(id) => (
          <select
            className="m-select"
            {...rowSelectProps(id, false)}
            value={device.theme}
            onChange={(event) => updateDeviceSettings({ theme: event.target.value as typeof device.theme })}
          >
            <option value="system">{t(settingsMessages, 'themeSystem')}</option>
            <option value="light">{t(settingsMessages, 'themeLight')}</option>
            <option value="dark">{t(settingsMessages, 'themeDark')}</option>
          </select>
        )}
      </SettingRow>

      <div data-setting="colorBlind"><Switch
        checked={device.colorBlindFriendly}
        onChange={(checked) => updateDeviceSettings({ colorBlindFriendly: checked })}
        label={t(settingsMessages, 'colorBlind')}
        description={t(settingsMessages, 'colorBlindHint')}
      /></div>
  </>;
}

export function DeviceGroup(): JSX.Element {
  const t = useT();
  const device = useDeviceSettings();
  const quiet = device.pageQuietHours;
  const heading = useId();
  const focus = useSectionFocus<HTMLHeadingElement>('device');
  const quietFocus = useSectionFocus<HTMLDivElement>('quiet');
  const shortcutFocus = useSectionFocus<HTMLDivElement>('shortcut');

  return (
    <section className="m-settings__group" aria-labelledby={heading}>
      <h2 data-section="device" ref={focus} tabIndex={-1} id={heading}>{t(settingsMessages, 'deviceTitle')}</h2>
      <p className="m-form__hint">{t(settingsMessages, 'deviceHint')}</p>

      <SettingRow setting="language" label={t(settingsMessages, 'language')}>
        {(id) => (
          <select
            className="m-select"
            {...rowSelectProps(id, false)}
            value={device.locale}
            onChange={(event) => updateDeviceSettings({ locale: event.target.value === 'en' ? 'en' : 'zh-CN' })}
          >
            <option value="zh-CN">简体中文</option>
            <option value="en">English</option>
          </select>
        )}
      </SettingRow>


      <div data-setting="palette" data-device-shortcut ref={shortcutFocus} tabIndex={-1}>
        <Switch checked={device.paletteShortcut} onChange={paletteShortcut => updateDeviceSettings({ paletteShortcut })}
          label={t(settingsMessages, 'paletteShortcut')} description={t(settingsMessages, 'paletteHint')} />
      </div>
      <SettingRow setting="pageAlerts" label={t(settingsMessages, 'pageAlerts')} hint={t(settingsMessages, 'pageAlertHint')}>
        {id => <select {...rowSelectProps(id, true)} data-device-alerts className="m-select" value={device.pageNotifications}
          onChange={event => updateDeviceSettings({ pageNotifications: event.target.value as typeof device.pageNotifications })}>
          {(['follow', 'silent', 'off'] as const).map(mode =>
            <option key={mode} value={mode}>{t(settingsMessages, mode)}</option>)}
        </select>}
      </SettingRow>
      <div data-setting="quiet" data-device-quiet ref={quietFocus} tabIndex={-1}>
        <Switch checked={quiet.enabled} disabled={device.pageNotifications === 'off'}
          onChange={enabled => updateDeviceSettings({ pageQuietHours: { enabled } })}
          label={t(settingsMessages, 'pageQuiet')} description={t(settingsMessages, 'pageQuietHint')} />
      </div>
      {quiet.enabled && device.pageNotifications !== 'off' && <div className="m-set-inline">
        {(['start', 'end'] as const).map(key => <label key={key} className="m-set-inline__field">
          <span className="m-form__label">{t(settingsMessages, key === 'start' ? 'quietStart' : 'quietEnd')}</span>
          <Input type="time" value={quiet[key]} onChange={event =>
            updateDeviceSettings({ pageQuietHours: { [key]: event.target.value } })} />
        </label>)}
      </div>}
      <div data-setting="offline"><OfflineSetting /></div>
    </section>
  );
}
