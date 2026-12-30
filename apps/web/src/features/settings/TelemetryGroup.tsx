/** FR-SEC-06 每次只改动本机上的一个采集项。查看与导出都重新向主机读取，避免沿用已撤销的选择。 */
import { useEffect, useId, useState, type JSX } from 'react';
import { Button, Switch } from '@marina/ui';
import { useTransport, useTransportStatus } from '../../app/transport.tsx';
import { canRequestDownload, exportJson } from '../../lib/download.ts';
import { useT } from '../../lib/i18n/index.ts';
import type { EnvironmentSettings, TelemetrySnapshot, TelemetrySwitch, TransportError } from '../../lib/transport.ts';
import { toTransportError } from '../threads/shared/hooks.ts';
import { FailureNotice } from './Row.tsx';
import { settingsMessages } from './messages.ts';
import { useSectionFocus } from '../../lib/section-focus.ts';
import { useSettings } from './save.tsx';

const SWITCHES = [
  ['version', 'telemetryVersion', 'telemetryVersionHint'],
  ['operatingSystem', 'telemetryOs', 'telemetryOsHint'],
  ['usageCounts', 'telemetryUsageCounts', 'telemetryUsageCountsHint'],
  ['featureUsage', 'telemetryFeatureUsage', 'telemetryFeatureUsageHint'],
  ['crashReports', 'telemetryCrashReports', 'telemetryCrashReportsHint'],
] as const;

function matches(selection: EnvironmentSettings['telemetry'], data: TelemetrySnapshot) {
  return SWITCHES.every(([key]) => selection[key] === Object.hasOwn(data, key));
}

export function TelemetryGroup(): JSX.Element | null {
  const t = useT();
  const heading = useId();
  const focus = useSectionFocus<HTMLHeadingElement>('privacy');
  const api = useSettings();
  const transport = useTransport();
  const online = useTransportStatus() === 'online';
  const current = api.settings?.telemetry;
  const [failure, setFailure] = useState<{ error: TransportError; exporting: boolean } | null>(null);
  const [preview, setPreview] = useState<{ data: TelemetrySnapshot; text: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const local = transport.kind === 'live' && transport.session === null &&
    transport.supports('telemetry.configure') && transport.supports('telemetry.export');
  useEffect(() => {
    setPreview(previous => previous && current && local && online && matches(current, previous.data) ? previous : null);
    setFailure(null);
  }, [current, online, local]);

  if (!current) return null;
  const disabled = api.busy || loading || !online;
  const change = async (item: TelemetrySwitch, enabled: boolean) => {
    setFailure(null);
    setPreview(null);
    const error = await api.chooseTelemetry(item, enabled);
    if (error) setFailure({ error, exporting: false });
  };
  const read = async (download: boolean) => {
    setLoading(true);
    setFailure(null);
    try {
      const data = await transport.call('telemetry.export', {});
      const text = JSON.stringify(data, null, 2) + '\n';
      if (!matches(current, data)) api.reload();
      setPreview({ data, text });
      if (download) {
        try { await exportJson('telemetry', text); }
        catch { setFailure({ error: toTransportError(t(settingsMessages, 'telemetrySaveFailed')), exporting: true }); }
      }
    } catch (error) {
      setPreview(null);
      setFailure({ error: toTransportError(error), exporting: true });
    } finally { setLoading(false); }
  };

  return <section className="m-settings__group m-telemetry" aria-labelledby={heading} aria-busy={disabled}>
    <h2 data-section="privacy" ref={focus} tabIndex={-1} id={heading}>{t(settingsMessages, 'telemetryTitle')}</h2>
    {!local ? <p className="m-form__hint">{t(settingsMessages, 'telemetryLocalOnly')}</p> : <>
      <p className="m-form__hint">{t(settingsMessages, 'telemetryHint')}</p>
      <div className="m-set-list" role="group" aria-labelledby={heading}>
        {SWITCHES.map(([item, label, hint]) => <div data-item={item} key={item}>
          <Switch checked={current[item]} disabled={disabled} onChange={checked => void change(item, checked)}
            label={t(settingsMessages, label)} description={t(settingsMessages, hint)} />
        </div>)}
      </div>
      <p className="m-form__hint">{t(settingsMessages, 'telemetryPrivacy')}</p>
      <div className="m-telemetry__actions">
        <Button size="sm" disabled={disabled} onClick={() => void read(false)}>
          {t(settingsMessages, preview ? 'telemetryRefresh' : 'telemetryShow')}
        </Button>
        <Button size="sm" disabled={disabled || !canRequestDownload()} onClick={() => void read(true)}>{t(settingsMessages, 'telemetryDownload')}</Button>
      </div>
      {!canRequestDownload() && <p className="m-form__hint">{t(settingsMessages, 'telemetrySaveFailed')}</p>}
      {preview && <>
        {Object.keys(preview.data).length === 1 && <p role="status" className="m-form__hint">{t(settingsMessages, 'telemetryEmpty')}</p>}
        <pre className="m-telemetry__preview" tabIndex={0} aria-label={t(settingsMessages, 'telemetryPreview')}>{preview.text}</pre>
      </>}
      <FailureNotice error={failure?.error ?? null} label={t(settingsMessages, failure?.exporting ? 'telemetryExportFailed' : 'saveFailed')} />
    </>}
  </section>;
}
