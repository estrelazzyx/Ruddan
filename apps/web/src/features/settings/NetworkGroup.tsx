/**
 * 「从其他设备访问」分组（FR-ENV-05）：默认只听本机的连接；开与关都要人在对话框里确认。
 * 开着的时候列出别的设备能打开的地址，并如实提醒这是明文连接。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useId, useState, type JSX } from 'react';
import { Switch } from '@marina/ui';
import { useTransport } from '../../app/transport.tsx';
import { useSectionFocus } from '../../lib/section-focus.ts';
import { useT } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import type { TransportError } from '../../lib/transport.ts';
import { useTransportCall } from '../threads/shared/hooks.ts';
import { FailureNotice, SettingRow } from './Row.tsx';
import { settingsMessages } from './messages.ts';
import { useSettings } from './save.tsx';

export function NetworkGroup(): JSX.Element | null {
  const t = useT();
  const transport = useTransport();
  const heading = useId();
  const focus = useSectionFocus<HTMLHeadingElement>('network');
  const api = useSettings();
  // 远程网关的地址要从环境状态里读，所以保存之后要重新取一次。
  const env = useTransportCall('env.status', {}, []);
  const current = api.settings;
  const [failure, setFailure] = useState<TransportError | null>(null);

  if (!current) return null;
  const disabled = api.busy;
  const on = current.networkAccess;

  const toggle = async (): Promise<void> => {
    setFailure(null);
    const issue = await api.save({ networkAccess: !on }, on
      ? {
          title: t(settingsMessages, 'networkOffConfirmTitle'),
          body: t(settingsMessages, 'networkOffConfirmBody'),
          onSaved: () => env.reload(),
          onFailure: setFailure,
        }
      : {
          title: t(settingsMessages, 'networkOnConfirmTitle'),
          body: t(settingsMessages, 'networkOnConfirmBody'),
          onSaved: () => env.reload(),
          onFailure: setFailure,
        });
    if (issue) setFailure(issue);
    else env.reload();
  };

  // 环境状态要等重新取到才会跟着变：以设置为准判断开没开，地址只在开着并且取到时显示。
  const urls = on && env.data?.networkAccess ? env.data.remote?.urls ?? [] : [];

  return (
    <section className="m-settings__group" aria-labelledby={heading} aria-busy={disabled}>
      <h2 data-section="network" ref={focus} tabIndex={-1} id={heading}>{t(settingsMessages, 'networkTitle')}</h2>
      <div data-setting="remote">
        <Switch
          checked={on}
          onChange={() => void toggle()}
          disabled={disabled}
          label={t(settingsMessages, 'networkAccess')}
          description={on ? t(settingsMessages, 'networkPlain') : t(settingsMessages, 'networkOffHint')}
        />
      </div>
      {on ? (
        urls.length > 0 ? (
          <SettingRow label={t(settingsMessages, 'networkUrls')}>
            {() => (
              <ul className="m-set-urls">
                {urls.map((url) => (
                  <li key={url}>
                    <code>{url}</code>
                  </li>
                ))}
              </ul>
            )}
          </SettingRow>
        ) : env.data && !env.error ? (
          <p className="m-form__warning" role="status">
            {t(settingsMessages, 'networkNoUrl')}
          </p>
        ) : null
      ) : null}
      <FailureNotice error={failure} label={t(settingsMessages, 'saveFailed')} />
      <p className="m-settings__more">
        {(transport.kind !== 'live' || transport.supports('session.list')) && <Link to="/settings/pairing">{t(settingsMessages, 'networkPairing')}</Link>}
      </p>
    </section>
  );
}
