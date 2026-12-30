import { useId, type ReactNode } from 'react';
import { Switch } from '@marina/ui';
import { choices, type Preferences } from '../../../lib/preferences.ts';
import { updateDeviceSettings, useDeviceSettings, type DeviceSettings } from '../../../lib/deviceSettings.ts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useSectionFocus } from '../../../lib/section-focus.ts';
import { SettingRow, rowSelectProps } from '../Row.tsx';

export function PreferencesGroup({ name, title, hint, children }: {
  name: string; title: string; hint?: string; children: ReactNode;
}) {
  const id = useId();
  const focus = useSectionFocus<HTMLHeadingElement>(name);
  return <section className="m-settings__group m-prefs" aria-labelledby={id}>
    <h2 id={id} ref={focus} data-section={name} tabIndex={-1}>{title}</h2>
    {hint && <p className="m-form__hint">{hint}</p>}
    {children}
  </section>;
}

export function Option({ name, label, hint, labels, unit = '' }: {
  name: keyof Preferences | 'diffLayout'; label: string; hint?: string; labels?: string[]; unit?: string;
}) {
  const current = useDeviceSettings()[name];
  if (typeof current === 'boolean') return <div data-setting={name}>
    <Switch label={label} description={hint} checked={current}
      onChange={next => updateDeviceSettings({ [name]: next })} />
  </div>;
  const options = name === 'diffLayout' ? ['unified', 'split'] : choices[name];
  return <SettingRow setting={name} label={label} hint={hint}>
    {id => <select className="m-select" {...rowSelectProps(id, !!hint)} value={current}
      onChange={event => {
        const value = options.find(o => String(o) === event.target.value);
        if (value !== undefined) updateDeviceSettings({ [name]: value });
      }}>
      {options.map((value, i) => <option key={String(value)} value={String(value)}>{labels?.[i] ?? String(value) + unit}</option>)}
    </select>}
  </SettingRow>;
}

export function Reset({ values }: { values: Partial<DeviceSettings> }) {
  const current = useDeviceSettings();
  const en = useLocale() === 'en';
  const changed = (Object.keys(values) as (keyof DeviceSettings)[]).some(key => values[key] !== current[key]);
  return <button type="button" className="m-action-link m-prefs__reset" data-pref-reset=""
    disabled={!changed} onClick={() => updateDeviceSettings(values)}>
    {en ? 'Restore defaults for this section' : '恢复本分区默认值'}
  </button>;
}
