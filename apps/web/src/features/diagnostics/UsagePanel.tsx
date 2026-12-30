import { useEffect, useRef, useState } from 'react';
import { Badge, Button } from '@marina/ui';
import { useTransport, useTransportStatus, useTransportSupports } from '../../app/transport.tsx';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import type { Transport, UsageChange, UsageSettings, UsageSummary } from '../../lib/transport.ts';
import { useTransportCall } from '../threads/shared/hooks.ts';
import { diagnosticsMessages as messages } from './messages.ts';
import { agents, matchesSource, providers, selectedSource, type Source } from './usage.ts';
import { UsageRetention } from './UsageRetention.tsx';
import { usagePeriod, validRetention, type Period } from './usage-period.ts';
import { UsageAliases, useUsageAliases } from './UsageAliases.tsx';
import { UsageReport } from './UsageReport.tsx';
import { PriceDialog, PriceList, type PriceTarget } from './UsagePrices.tsx';
import './usage.css';

const directories = { codex: '~/.codex/sessions/**/rollout-*.jsonl', claude: '~/.claude/projects/*/*.jsonl' };
type Props = { environmentId?: string; now: number; onExport: (data: UsageSummary | null) => void };

export function UsagePanel({ environmentId, now, onExport }: Props) {
  const transport = useTransport();
  const en = useLocale() === 'en';
  const t = useT();
  const status = useTransportStatus();
  const settingsWired = useTransportSupports('usage.settings');
  const configureWired = useTransportSupports('usage.configure');
  const local = status === 'online' && transport.kind === 'live' && transport.session === null && settingsWired && configureWired;
  const [settings, setSettings] = useState<{ transport: Transport; value: UsageSettings } | null>(null);
  const [revision, setRevision] = useState(0);
  const [source, setSource] = useState<Source>('marina');
  const [period, setPeriod] = useState<Period>(30);
  const [reported, setReported] = useState<{ transport: Transport; days: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [editing, setEditing] = useState<PriceTarget | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const access = local && settings?.transport === transport ? settings.value : null;
  const aliases = useUsageAliases(local ? environmentId : undefined);
  const active = selectedSource(source, access);
  // 远程只能从摘要得知保留天数。切换周期时摘要会清空，保留最近一次同一连接的限制。
  const retention = access?.retentionDays ?? (reported?.transport === transport ? reported.days : undefined);
  const { days, ranges } = usagePeriod(period, retention);
  const summary = useTransportCall('usage.summary', { days, ...(active === 'history' ? { source: active } : {}) },
    [days, active, revision]);
  const report = summary.data && matchesSource(summary.data, active) ? summary.data : null;
  useEffect(() => {
    if (validRetention(report?.retentionDays)) setReported({ transport, days: report.retentionDays });
  }, [transport, report?.retentionDays]);
  useEffect(() => {
    onExport(active === 'marina' && report?.source === 'marina' ? report : null);
  }, [active, report, onExport]);

  // 普通用量查询不要求本机权限。设置和历史只对本机连接开放，跨标签页只广播失效信号。
  useEffect(() => {
    let live = true;
    setSettings(null);
    setSource('marina');
    setEditing(null);
    setFailed(false);
    setSaveError(false);
    if (!local) return;
    void transport.call('usage.settings', {}).then(data => {
      if (live) setSettings({ transport, value: data });
    }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [local, transport, revision]);
  useEffect(() => {
    if (!local || typeof BroadcastChannel === 'undefined') return;
    let feed: BroadcastChannel;
    try { feed = new BroadcastChannel('marina:usage:changed'); } catch { return; }
    channel.current = feed;
    feed.onmessage = () => {
      setSource('marina');
      setSettings(null);
      setRevision(value => value + 1);
    };
    return () => { feed.close(); channel.current = null; };
  }, [local]);

  const change = async (change: UsageChange) => {
    if (!access || busy || transport.session !== null) return;
    // 隐去旧内容先于请求发出。拒绝或撤回后，不因迟到的历史响应而重新显示。
    if (change.kind === 'history' || change.kind === 'retention') setSource('marina');
    setBusy(true);
    setSaveError(false);
    try {
      const next = await transport.call('usage.configure', { change });
      setSettings({ transport, value: next });
      setEditing(null);
      try { channel.current?.postMessage('changed'); } catch { /* 仅影响同源其他页面的即时刷新。 */ }
      if (change.kind === 'retention' && validRetention(next.retentionDays)) {
        setReported({ transport, days: next.retentionDays });
      }
      if (change.kind !== 'history') summary.reload();
    } catch {
      setSaveError(true);
    } finally {
      setBusy(false);
    }
  };
  const openPrice = (target: PriceTarget) => { setSaveError(false); setEditing(target); };
  const allowHistory = selectedSource('history', access) === 'history';
  const failure = en ? 'Could not save these settings. Try again.' : '设置保存失败，请重试。';
  return <div className="m-usage">
    <div className="m-diag__group-head">
      {local && <div className="m-usage__sources" role="group" aria-label={en ? 'Usage source' : '统计来源'}>
        <button type="button" aria-pressed={active === 'marina'} onClick={() => setSource('marina')}>Ruddan</button>
        <button type="button" aria-pressed={active === 'history'} disabled={!allowHistory || busy}
          onClick={() => setSource('history')}>{en ? 'Agent history' : '智能体历史'}</button>
      </div>}
      <div className="m-diag__range" role="group" aria-label={t(messages, 'usageRange')}>
        {ranges.map(value => {
          const preset = value === 7 || value === 30 || value === 90;
          const label = preset ? t(messages, `days${value}`) : en
            ? (value === 1 ? 'Last day' : 'All ' + value + ' days') : (value === 1 ? '最近 1 天' : '全部 ' + value + ' 天');
          return <button key={value} type="button" className="m-chip" disabled={busy}
            aria-pressed={days === value} onClick={() => setPeriod(preset ? value : 'full')}>{label}</button>;
        })}
      </div>
    </div>
    <div className="m-usage__caption">
      <span>{active === 'history' ? (en ? 'Authorized history can overlap with Ruddan. Do not add the two views.' :
        '已授权的历史可能包含 Ruddan 会话，两份统计不能相加。') : (en ? 'Usage reported in Ruddan sessions.' : '仅统计 Ruddan 会话上报的用量。')}
        {' '}{t(messages, 'usageHint')}</span>
      <Button size="sm" loading={summary.refreshing} disabled={summary.loading || busy} onClick={summary.reload}>
        {en ? 'Refresh' : '刷新'}
      </Button>
    </div>
    {access && <HistoryAccess settings={access} change={change} busy={busy} />}
    {saveError && !editing && <p className="m-error" role="alert">{failure}</p>}
    {summary.loading && <span className="m-form__hint" role="status">{en ? 'Loading usage…' : '正在读取用量…'}</span>}
    {(summary.error || (summary.data && !report)) && <div role="alert" className="m-error">
      <span>{active === 'history' ? (en ? 'History unavailable. Check permissions and try again.' : '历史读取失败，请检查授权后重试。')
        : (en ? 'Unable to load usage.' : '读取用量失败。')}</span>
      <Button size="sm" onClick={summary.reload}>{t(messages, 'retry')}</Button>
    </div>}
    {report && <UsageReport rules={aliases?.rules ?? []} summary={report} now={now} edit={access && !busy ? openPrice : undefined} />}
    {local && failed && <div role="alert" className="m-error">
      <span>{en ? 'Unable to load usage settings.' : '无法读取用量设置。'}</span>
      <Button size="sm" onClick={() => setRevision(value => value + 1)}>{t(messages, 'retry')}</Button>
    </div>}
    {validRetention(access?.retentionDays) && <UsageRetention key={access.retentionDays}
      current={access.retentionDays} change={change} busy={busy} />}
    {aliases && <UsageAliases key={environmentId + active} {...aliases} rows={report?.byProvider ?? []} />}
    {access && <>
      <PriceList prices={access.prices} edit={openPrice} busy={busy} />
      {editing && <PriceDialog target={editing} prices={access.prices} change={change} busy={busy}
        error={saveError ? failure : ''} close={() => { setEditing(null); setSaveError(false); }} />}
    </>}
  </div>;
}

function HistoryAccess({ settings, change, busy }: {
  settings: UsageSettings; change: (change: UsageChange) => Promise<void>; busy: boolean;
}) {
  const en = useLocale() === 'en';
  const allowed = agents.filter(key => settings.history[key] === true).length;
  const undecided = agents.some(key => settings.history[key] === null);
  const [expanded, setExpanded] = useState(undecided);
  return <details className="m-usage__section" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{en ? 'Local history permissions' : '本机历史读取权限'}
      <span>{en ? 'Allowed' : '已允许'} {allowed} / {agents.length}</span></summary>
    <p className="m-form__hint">{en
      ? 'Choose which agents Ruddan may read on this host. Opening Agent history scans local session logs for usage only. It skips credential files. Revoke access at any time.'
      : '是否允许 Ruddan 读取以下智能体的本机历史？选择「智能体历史」时才以只读方式统计会话日志中的用量。不会读取登录令牌文件，可随时撤回。'}</p>
    {agents.map(provider => {
      const value = settings.history[provider];
      const save = (allowed: boolean) => void change({ kind: 'history', provider, allowed });
      return <div key={provider} className="m-usage__item" role="group" aria-label={providers[provider]}>
        <div><strong>{providers[provider]}</strong>{' '}
          <Badge tone={value ? 'success' : 'neutral'}>{value === null ? (en ? 'Undecided' : '待选择')
            : value ? (en ? 'Allowed' : '已允许') : (en ? 'Denied' : '已拒绝')}</Badge>
          <code>{directories[provider]}</code></div>
        <div className="m-usage__actions">
          {value === null && <Button size="sm" disabled={busy} onClick={() => save(false)}>{en ? 'Deny' : '拒绝'}</Button>}
          <Button size="sm" disabled={busy} variant={value ? 'secondary' : 'primary'} onClick={() => save(!value)}>
            {value ? (en ? 'Revoke' : '撤回授权') : (en ? 'Allow' : '允许读取')}
          </Button>
        </div>
      </div>;
    })}
  </details>;
}
