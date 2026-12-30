/**
 * 诊断页（FR-OPS-04、09；FR-INS-08；FR-USE-01）：连接与环境、智能体自检、分阶段诊断、最近错误、用量与估算成本，
 * 外加一键导出脱敏诊断包。服务端没接入的那几项如实写明“还没有接入”，不装样子。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useEffect, useState, type JSX } from 'react';
import { Badge, Button, Card, useToast } from '@marina/ui';
import { useTransport, useTransportStatus, useTransportSupports } from '../../app/transport.tsx';
import { canRequestDownload, exportJson } from '../../lib/download.ts';
import { useLocale, useT, type Translate } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import { type DiagnosticsReport, type DiagnosticStageStatus, type ProviderFinding, type UsageSummary } from '../../lib/transport.ts';
import { formatRelativeTime } from '../threads/shared/format.ts';
import { toTransportError, useNow, useTransportCall } from '../threads/shared/hooks.ts';
import { useSectionFocus } from '../../lib/section-focus.ts';
import { buildDiagnosticsBundle } from './bundle.ts';
import { ActivityPanel } from './ActivityPanel.tsx';
import { SectionNav, SectionPanel } from '../../app/shell/SectionNav.tsx';
import { ConnectionHelp } from './ConnectionHelp.tsx';
import { sameConnection, stageSummary, type DiagnosticScope } from './connection-checks.ts';
import { diagnosticsMessages } from './messages.ts';
import { providerCheck, providerSettingsLink } from './provider-checks.ts';
import { UsagePanel } from './UsagePanel.tsx';
import './diagnostics.css';

const STAGE_LABEL: Record<DiagnosticStageStatus, 'stageOk' | 'stageFailed' | 'stageSkipped' | 'stageUnknown'> = {
  ok: 'stageOk',
  failed: 'stageFailed',
  skipped: 'stageSkipped',
  unknown: 'stageUnknown',
};
const STAGE_TONE: Record<DiagnosticStageStatus, 'success' | 'danger' | 'neutral' | 'warning'> = {
  ok: 'success',
  failed: 'danger',
  skipped: 'neutral',
  unknown: 'warning',
};
const LINK_LABEL: Record<'online' | 'offline' | 'reconnecting', 'linkOnline' | 'linkOffline' | 'linkReconnecting'> = {
  online: 'linkOnline',
  offline: 'linkOffline',
  reconnecting: 'linkReconnecting',
};

function uptimeLabel(t: Translate, ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return t(diagnosticsMessages, 'uptimeMoment');
  if (minutes < 60) return t(diagnosticsMessages, 'uptimeMinute', { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(diagnosticsMessages, 'uptimeHour', { hours, minutes: minutes % 60 });
  return t(diagnosticsMessages, 'uptimeDay', { days: Math.floor(hours / 24), hours: hours % 24 });
}

type DiagnosticRun = { scope: DiagnosticScope; report?: DiagnosticsReport; error?: string };

export default function DiagnosticsPage(): JSX.Element {
  const t = useT();
  const locale = useLocale();
  const transport = useTransport();
  const now = useNow(30_000);
  const { toast } = useToast();
  const link = useTransportStatus();
  const online = link === 'online';
  const environment = 'environmentId' in transport && typeof transport.environmentId === 'string' ? transport.environmentId : undefined;
  const sessionId = transport.session?.id;
  const canReadErrors = !transport.session || transport.session.scopes.includes('thread:read');
  const env = useTransportCall('env.status', {}, [environment, sessionId]);
  const adapters = useTransportCall('provider.adapters', {}, [environment, sessionId]);
  const discovery = useTransportCall('provider.discover', {}, [environment, sessionId]);
  const settingsLink = providerSettingsLink(transport);
  const diagnosticsWired = useTransportSupports('diagnostics.run');
  const activityWired = useTransportSupports('activity.list');
  const usageWired = useTransportSupports('usage.summary');

  const stagesHeading = useSectionFocus<HTMLHeadingElement>('stages');
  const errorsHeading = useSectionFocus<HTMLHeadingElement>('errors');
  const usageHeading = useSectionFocus<HTMLHeadingElement>('usage');
  const exportHeading = useSectionFocus<HTMLHeadingElement>('export');

  const [usage, setUsage] = useState<UsageSummary | null>(null);

  const [run, setRun] = useState<DiagnosticRun | null>(null);
  const [includePaths, setIncludePaths] = useState(false);
  const [saving, setSaving] = useState(false);
  const downloadable = canRequestDownload();
  const scope: DiagnosticScope | null = online && env.data && !env.refreshing &&
    (!environment || env.data.environmentId === environment)
    ? { transport, environmentId: env.data.environmentId, startedAt: env.data.startedAt, sessionId, locale } : null;
  const current = diagnosticsWired && run && sameConnection(run.scope, scope, link) ? run : null;
  const report = current?.report ?? null;
  const summary = report && stageSummary(report);
  const reportBusy = !!current && !current.report && !current.error;

  useEffect(() => {
    setRun(null);
    setIncludePaths(false);
    return transport.subscribe(event => {
      if (event.type === 'connection.health' && event.state !== 'online') {
        setRun(null);
        setIncludePaths(false);
      }
    });
  }, [transport, sessionId, environment, env.data?.environmentId, env.data?.startedAt, locale]);

  // 只有主动点击才发起诊断。后到的旧回答不得覆盖重连后的结果。
  const runDiagnostics = async (): Promise<void> => {
    if (!scope || reportBusy || !diagnosticsWired) return;
    const pending = { scope };
    setRun(pending);
    try {
      const result = await transport.call('diagnostics.run', { clientTime: Date.now(), locale });
      setRun(prior => prior === pending ? { scope, report: result } : prior);
    } catch (error) {
      const code = toTransportError(error).code || 'unknown';
      setRun(prior => prior === pending ? { scope, error: code } : prior);
    }
  };

  const exportDisabled = !scope || reportBusy || saving || !downloadable;
  const exportBundle = async (paths: 'redacted' | 'full'): Promise<void> => {
    if (exportDisabled || !env.data) return;
    const bundle = buildDiagnosticsBundle({
      includePaths: paths === 'full',
      environment: env.data,
      adapters: (adapters.data?.adapters ?? []).map(({ id }) => ({ id })),
      discovery: discovery.data,
      diagnostics: report,
      usage: usageWired ? usage : null,
    });
    setSaving(true);
    try {
      const result = await exportJson('diagnostics', JSON.stringify(bundle, null, 2));
      if (paths === 'full' && (result === 'saved' || result === 'requested')) setIncludePaths(false);
      if (result === 'saved') toast({ title: t(diagnosticsMessages, 'exported'), tone: 'success' });
      if (result === 'requested') toast({ title: t(diagnosticsMessages, 'downloadRequested'), tone: 'info' });
      if (result === 'cancelled') toast({ title: t(diagnosticsMessages, 'exportCancelled'), tone: 'info' });
    } catch {
      toast({ title: t(diagnosticsMessages, 'exportFailed'), tone: 'danger' });
    } finally {
      setSaving(false);
    }
  };

  const activity = !!(scope && env.data && canReadErrors && activityWired && transport.supports('activity.list'));
  const network = env.data
    ? env.data.networkAccess
      ? (env.data.remote
        ? t(diagnosticsMessages, 'networkOn', { port: env.data.remote.port })
        : t(diagnosticsMessages, 'networkGatewayDown'))
      : t(diagnosticsMessages, 'networkOff')
    : '';

  return (
    <div className="m-page m-diag m-indexed">
      <header className="m-page-head">
        <h1>{t(diagnosticsMessages, 'title')}</h1>
        <Button variant="primary" disabled={exportDisabled} onClick={() => void exportBundle('redacted')}>
          {t(diagnosticsMessages, 'quickExport')}
        </Button>
      </header>

      <SectionNav loading={env.loading} items={[
        ['connection', t(diagnosticsMessages, 'connectionTitle')],
        online && ['agents', t(diagnosticsMessages, 'providersTitle')],
        online && ['stages', t(diagnosticsMessages, 'stagesTitle')],
        online && diagnosticsWired && ['errors', t(diagnosticsMessages, 'errorsTitle')],
        activity && ['activity', diagnosticsMessages[locale].activityTitle],
        ['usage', t(diagnosticsMessages, 'usageTitle')],
        ['export', t(diagnosticsMessages, 'exportTitle')],
      ]}>
      {online && env.error ? (
        <div className="m-error" role="alert">
          <span>{t(diagnosticsMessages, 'loadFailed')}</span>
          <Button onClick={env.reload}>{t(diagnosticsMessages, 'retry')}</Button>
        </div>
      ) : null}

      <SectionPanel name="connection"><Card padded>
        <div className="m-diag__group-head">
          <h2 data-section="connection">{t(diagnosticsMessages, 'connectionTitle')}</h2>
        <div className="m-diag__link" role="status">
          <Badge tone={online ? 'success' : 'warning'}>{t(diagnosticsMessages, LINK_LABEL[link])}</Badge>
          {!online && <span>{t(diagnosticsMessages, 'offlineHint')}</span>}
        </div>
        </div>
        {(!online || env.error) && <ConnectionHelp reason={env.error?.code} />}
        {scope && env.data ? (
          <dl className="m-diag__facts">
            <Fact label={t(diagnosticsMessages, 'environment')} value={env.data.name} />
            <Fact label={t(diagnosticsMessages, 'version')} value={env.data.version} />
            <Fact label={t(diagnosticsMessages, 'protocol')} value={`v${env.data.protocol}`} />
            <Fact label={t(diagnosticsMessages, 'uptime')} value={uptimeLabel(t, now - env.data.startedAt)} />
            <Fact label={t(diagnosticsMessages, 'pid')} value={String(env.data.pid)} />
            <Fact label={t(diagnosticsMessages, 'port')} value={String(env.data.port)} />
            <Fact label={t(diagnosticsMessages, 'dataDir')} value={env.data.dataDir} code />
            <Fact
              label={t(diagnosticsMessages, 'network')}
              value={network}
              extra={<Link to="/settings?section=network">{t(diagnosticsMessages, 'changeNetwork')}</Link>}
            />
          </dl>
        ) : null}
      </Card></SectionPanel>

      {online && <SectionPanel name="agents"><Card padded>
        <div className="m-diag__group-head">
          <h2 data-section="agents">{t(diagnosticsMessages, 'providersTitle')}</h2>
          <div className="m-diag__provider-actions">
            {settingsLink && <Link to={settingsLink}>{t(diagnosticsMessages, 'managePaths')}</Link>}
            <Button size="sm" loading={discovery.refreshing && discovery.data !== null} disabled={discovery.loading} onClick={discovery.reload}>
              {t(diagnosticsMessages, 'recheck')}
            </Button>
          </div>
        </div>
        <p className="m-form__hint">{t(diagnosticsMessages, 'providersHint')}</p>
        {discovery.error ? (
          <div className="m-error" role="alert">
            <span>{t(diagnosticsMessages, 'loadFailed')}</span>
            <Button onClick={discovery.reload}>{t(diagnosticsMessages, 'retry')}</Button>
          </div>
        ) : null}
        {discovery.data && !discovery.refreshing ? (
          <>
            <p className="m-form__hint">
              {t(diagnosticsMessages, 'checkedAt', { time: formatRelativeTime(discovery.data.checkedAt, now, locale) })}
            </p>
            <div className="m-diag__table-wrap">
              <table className="m-diag__table">
                <thead>
                  <tr>
                    <th>{t(diagnosticsMessages, 'colBinary')}</th>
                    <th>{t(diagnosticsMessages, 'colState')}</th>
                    <th>{t(diagnosticsMessages, 'colVersion')}</th>
                    <th>{t(diagnosticsMessages, 'colWhere')}</th>
                  </tr>
                </thead>
                <tbody>
                  {discovery.data.findings.map((finding) => (
                    <FindingRow key={finding.binary} finding={finding} />
                  ))}
                </tbody>
              </table>
            </div>
            <details className="m-diag__paths">
              <summary>{t(diagnosticsMessages, 'searchPath')}</summary>
              <dl className="m-diag__facts">
                <Fact label={t(diagnosticsMessages, 'servicePath')} value={discovery.data.servicePath} code />
                <Fact
                  label={t(diagnosticsMessages, 'shellPath')}
                  value={discovery.data.shellPath ?? t(diagnosticsMessages, 'shellPathUnknown')}
                  code={discovery.data.shellPath !== null}
                />
              </dl>
            </details>
          </>
        ) : null}
      </Card></SectionPanel>}

      {online && <SectionPanel name="stages"><Card padded>
        <div className="m-diag__group-head">
          <h2 data-section="stages" ref={stagesHeading} tabIndex={-1}>{t(diagnosticsMessages, 'stagesTitle')}</h2>
          {diagnosticsWired && (
            <Button size="sm" variant="primary" loading={reportBusy} disabled={!scope} onClick={() => void runDiagnostics()}>
              {t(diagnosticsMessages, 'run')}
            </Button>
          )}
        </div>
        <p className="m-form__hint">{t(diagnosticsMessages, diagnosticsWired ? 'stagesHint' : 'notWired')}</p>
        {current?.error && <div className="m-error" role="alert">
          {t(diagnosticsMessages, current.error === 'permission_denied' ? 'runDenied' : 'runFailed')}
        </div>}
        {report && summary && <>
          <div className="m-diag__group-head">
            <span className="m-form__hint">{t(diagnosticsMessages, 'hostTime', { time: new Date(report.generatedAt).toLocaleString(locale) })}</span>
            {!summary.failed && <Badge tone={summary.unknown ? 'warning' : 'success'}>
              {t(diagnosticsMessages, summary.unknown ? 'partlyKnown' : summary.skipped ? 'checkedPassed' : 'allPassed')}
            </Badge>}
          </div>
          {summary.failed && <div className="m-diag__failure" role="alert">
            <strong>{t(diagnosticsMessages, 'firstFailure', { label: summary.failed.label })}</strong>
            {summary.failed.detail && <span>{summary.failed.detail}</span>}
            <b>{t(diagnosticsMessages, 'fixLabel')}</b>
            <span>{summary.failed.fix?.trim() || t(diagnosticsMessages, 'seeHelp')}</span>
          </div>}
          <ol className="m-diag__stages">
            {report.stages.map(stage => (
              <li key={stage.id}>
                <Badge tone={STAGE_TONE[stage.status]}>{t(diagnosticsMessages, STAGE_LABEL[stage.status])}</Badge>
                <div className="m-diag__stage-text">
                  <strong>{stage.label}</strong>
                  {stage !== summary.failed && stage.detail && <span>{stage.detail}</span>}
                  {stage !== summary.failed && stage.fix && <p className="m-form__warning">{stage.fix}</p>}
                </div>
              </li>
            ))}
          </ol>
        </>}
        {!env.error && (!diagnosticsWired || current?.error || summary?.help) && <ConnectionHelp reason={current?.error} />}
      </Card></SectionPanel>}

      {online && diagnosticsWired ? (
        <SectionPanel name="errors"><Card padded>
          <h2 data-section="errors" ref={errorsHeading} tabIndex={-1}>{t(diagnosticsMessages, 'errorsTitle')}</h2>
          {!canReadErrors ? (
            <p className="m-form__hint">{t(diagnosticsMessages, 'errorsDenied')}</p>
          ) : !report ? (
            <p className="m-form__hint">{t(diagnosticsMessages, 'errorsRunFirst')}</p>
          ) : report.recentErrors.length === 0 ? (
            <p className="m-form__hint">{t(diagnosticsMessages, 'errorsEmpty')}</p>
          ) : (
            <ul className="m-diag__errors">
              {report.recentErrors.map((error, index) => (
                <li key={`${error.at}-${index}`}>
                  <time>{formatRelativeTime(error.at, now, locale)}</time>
                  <span>{error.message}</span>
                </li>
              ))}
            </ul>
          )}
        </Card></SectionPanel>
      ) : null}

      {activity && scope && env.data && <SectionPanel name="activity">
        <ActivityPanel key={JSON.stringify([scope.environmentId, scope.startedAt, sessionId])} hostTime={env.data.now} /></SectionPanel>}

      <SectionPanel name="usage"><Card padded>
        <h2 data-section="usage" ref={usageHeading} tabIndex={-1}>{t(diagnosticsMessages, 'usageTitle')}</h2>
        {usageWired ? <UsagePanel environmentId={env.data?.environmentId} now={now} onExport={setUsage} /> : (
          <p className="m-form__hint">{t(diagnosticsMessages, 'notWired')}</p>
        )}
      </Card></SectionPanel>

      <SectionPanel name="export"><Card padded>
        <h2 data-section="export" ref={exportHeading} tabIndex={-1}>{t(diagnosticsMessages, 'exportTitle')}</h2>
        <p className="m-form__hint">{t(diagnosticsMessages, 'exportHint')}</p>
        {!downloadable && <p role="status">{t(diagnosticsMessages, 'downloadUnavailable')}</p>}
        <label className="m-diag__check">
          <input type="checkbox" disabled={!scope || saving || !downloadable} checked={includePaths} onChange={(event) => setIncludePaths(event.target.checked)} />
          <span>{t(diagnosticsMessages, 'includePaths')}</span>
        </label>
        <Button variant="primary" disabled={exportDisabled}
          onClick={() => void exportBundle(includePaths ? 'full' : 'redacted')}>
          {t(diagnosticsMessages, includePaths ? 'exportFull' : 'export')}
        </Button>
      </Card></SectionPanel>
      </SectionNav>
    </div>
  );
}

function Fact(props: { label: string; value: string; code?: boolean; extra?: JSX.Element }): JSX.Element {
  return (
    <div className="m-diag__fact">
      <dt>{props.label}</dt>
      <dd>
        {props.code ? <code>{props.value}</code> : props.value}
        {props.extra ? <span className="m-diag__fact-extra">{props.extra}</span> : null}
      </dd>
    </div>
  );
}

function FindingRow(props: { finding: ProviderFinding }): JSX.Element {
  const { finding } = props;
  const t = useT();
  const state = providerCheck(finding, useLocale());
  return (
    <tr>
      <td><code>{finding.binary}</code></td>
      <td>
        <Badge tone={state.tone}>{state.label}</Badge>
        {state.note && <span className="m-diag__note">{state.note}</span>}
      </td>
      <td data-label={t(diagnosticsMessages, 'colVersion')}>{finding.status === 'found' ? finding.version ?? '—' : '—'}</td>
      <td data-label={t(diagnosticsMessages, 'colWhere')}><code>{finding.status === 'notInstalled' ? '—' : finding.path}</code></td>
    </tr>
  );
}
