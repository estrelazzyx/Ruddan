import { Fragment, useEffect, useId, useState } from 'react';
import { KNOWN_AGENTS } from '@marina/onboarding-core/guidance';
import { Button, Input } from '@marina/ui';
import { useGuestIntent, useRemoteSession, useTransport, useTransportStatus } from '../../app/transport.tsx';
import { useSettingRequest } from './preferences/SettingsFinder.tsx';
import { useActiveSection } from '../../app/shell/SectionNav.tsx';
import { chatDefaultsKey } from '../threads/models/defaults.ts';
import { AgentModels, ProviderDefault } from './ProviderModels.tsx';
import { useModelPreferences } from './preferences/useModelPreferences.ts';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import type { ProviderFinding, ProviderPath, Transport } from '../../lib/transport.ts';
import { useSectionFocus } from '../../lib/section-focus.ts';
import { toTransportError } from '../threads/shared/hooks.ts';
import { AgentMark, Icon } from '../../app/shell/Icon.tsx';
import { agents, canManageInstances } from './provider-instance.ts';
import { canManagePaths, MAX_PROGRAM_PATH, pathChange, pathFailure, validProgramPath } from './provider-path.ts';
import { pathMessages as messages } from './provider-path-messages.ts';
import './provider-path.css';

type State = {
  client: Transport;
  entries: ProviderPath[];
  draft?: string;
  saving?: boolean;
  error?: ReturnType<typeof pathFailure> | 'readFailed';
  success?: 'saved' | 'restored';
};

function environment(client: Transport) {
  return 'environmentId' in client && typeof client.environmentId === 'string' ? client.environmentId : null;
}

export function ProviderPaths() {
  const client = useTransport();
  const status = useTransportStatus();
  const session = useRemoteSession();
  const guest = useGuestIntent();
  if (status !== 'online' || session || !canManagePaths(client, guest)) return null;
  const host = environment(client);
  return <PathEditor key={host} client={client} host={host} />;
}

function PathEditor({ client, host }: { client: Transport; host: string | null }) {
  const t = useT();
  const heading = useId();
  const en = useLocale() === 'en';
  const activePanel = useActiveSection();
  const visit = useSettingRequest();
  const models = useModelPreferences(chatDefaultsKey(client), 'providers');
  const accounts = canManageInstances(client, false);
  const help = useId();
  const focus = useSectionFocus<HTMLHeadingElement>('providers');
  const [showAll, expand] = useState(false);
  const [report, setReport] = useState<{ checking?: boolean; failed?: boolean; results?: ProviderFinding[] }>({});
  const [binary, select] = useState('');
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<State | null>(null);
  const view = state?.client === client && environment(client) === host ? state : null;
  const entry = view?.entries.find(item => item.binary === binary);
  const path = view?.draft ?? entry?.path ?? '';
  const dirty = path !== (entry?.path ?? '');
  const invalid = dirty && !validProgramPath(path);
  const stale = view?.error === 'conflict' || view?.error === 'uncertain';
  const busy = !view || !!view.saving || !!report.checking;

  useEffect(() => {
    let active = true;
    setState(null);
    setReport({});
    // 断线后不重放修改。新连接只读取主机上的当前设置，旧请求的迟到结果作废。
    const local = () => active && canManagePaths(client, false) && environment(client) === host;
    void Promise.resolve().then(async () => {
      if (!local()) return;
      const result = await client.call('provider.paths', {});
      if (local()) setState({ client, entries: result.entries });
    }).catch(() => {
      if (local()) setState({ client, entries: [], error: 'readFailed' });
    });
    return () => { active = false; };
  }, [client, host, revision]);

  async function save(value: string | null) {
    if (!view || busy || stale || !entry || !canManagePaths(client, false) || environment(client) !== host) return;
    const change = pathChange(entry, value);
    if (!change) return;
    const pending: State = { ...view, saving: true, error: undefined, success: undefined };
    setState(pending);
    setReport({});
    try {
      const result = await client.call('provider.setPath', change);
      setState(prior => prior === pending ? { client, entries: result.entries, success: value === null ? 'restored' : 'saved' } : prior);
    } catch (error) {
      const issue = pathFailure(toTransportError(error).code);
      setState(prior => prior === pending ? { ...pending, saving: false, error: issue } : prior);
    }
  }

  async function check() {
    if (busy || dirty || stale || !canManagePaths(client,false) || environment(client) !== host) return;
    setReport({checking:true});
    try {
      const result = await client.call('provider.discover',{});
      // 其他窗口可能在检测过程中改了路径，状态只对应本页读取的那条设置。
      const results = result.findings.filter(item => {
        const configured = view?.entries.find(x => x.binary === item.binary)?.path;
        return item.status === 'overrideInvalid' || (item.status === 'found' && item.customPath)
          ? configured === item.path : configured === null;
      });
      setReport({results});
    } catch { setReport({failed:true}); }
  }

  // 搜索或从账号返回只改变展开项，不执行安装检查，不丢下未保存的路径。
  const request = visit.query.get('setting');
  const wanted = request?.match(/^(?:agent|model)-(.+)$/)?.[1];
  const [located, locate] = useState<typeof visit>();
  useEffect(() => {
    if (activePanel !== 'providers' || visit === located || !wanted || !view || busy || stale || dirty) return;
    if (!view.entries.some(e => e.binary === wanted)) return;
    select(wanted);
    locate(visit);
  }, [activePanel, view, wanted, visit, located, dirty, stale, busy]);

  const entries = view?.entries ?? [];
  const primary = entries.filter(item => item.path !== null || agents.some(a => a.program === item.binary));
  const more = entries.filter(item => !primary.includes(item));
  const details = (binary:string) => report.results?.find(f => f.binary === binary);
  const extras = more.filter(item => {
    const finding=details(item.binary);
    return finding && finding.status!=='notInstalled';
  }).length;
  const expanded = showAll || (!!entry && more.includes(entry));
  const choices = primary.length ? [...primary, ...(expanded ? more : [])] : entries;

  function renderActions() {
    return <>
      {view?.error && <div className="m-error" role="alert">{t(messages, view.error)}</div>}
      {view?.success && <span role="status" className="m-form__hint">{t(messages, view.success)}</span>}
      <div className="m-set-inline">
        {entry && <>
          {dirty && !stale && <Button size="sm" disabled={busy} onClick={() => setState({ client, entries })}>{t(messages, 'cancel')}</Button>}
          {dirty && <Button size="sm" variant="primary" disabled={busy || stale || invalid} onClick={() => void save(path)}>
            {t(messages, 'save')}
          </Button>}
          {!dirty && entry.path !== null && <Button size="sm" disabled={busy || stale} onClick={() => void save(null)}>
            {t(messages, 'reset')}
          </Button>}
        </>}
        {(!dirty || stale) && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRevision(n => n + 1)}>
          {t(messages, dirty ? 'discard' : 'refresh')}
        </Button>}
      </div>
    </>;
  }

  return <section className="m-settings__group m-provider-path" aria-labelledby={heading} aria-busy={busy}>
    <div className="m-agent-list__heading">
      <h2 data-section="providers" tabIndex={-1} id={heading} ref={focus}>{t(messages, 'title')}</h2>
      {client.supports('provider.discover') && <Button size="sm" data-check-programs="" disabled={busy||dirty||stale||!entries.length}
        onClick={() => void check()}>{t(messages, report.checking ? 'testing' : 'test')}</Button>}
    </div>
    <ProviderDefault models={models} accounts={accounts} />
    <p className="m-form__hint">{t(messages, 'scope')}</p>
    {wanted && binary !== wanted && dirty &&
      <p className="m-form__warning" role="status">{en ? 'Save or cancel your path edit before switching.' : '请先保存或取消当前路径修改，再切到其他提供方。'}</p>}
    {report.failed && <span role="alert" className="m-error">{t(messages,'testFailed')}</span>}
    {!view ? <span className="m-form__hint" role="status">{t(messages, 'loading')}</span> :
      entries.length ? <div className="m-agent-list" role="group" aria-label={t(messages, 'program')}>
        {choices.map(item => {
          const current = item.binary === binary;
          const label = agents.find(agent => agent.program === item.binary)?.name ??
            KNOWN_AGENTS.find(a => a.binary === item.binary)?.label ?? item.binary;
          const finding = details(item.binary);
          const found = finding?.status === 'found' || finding?.status === 'notOnServicePath' ? finding : undefined;
          const missing = item.valid === false || finding?.status === 'overrideInvalid';
          const kind = missing ? 'invalid' : found ? 'found' : finding?.status === 'notInstalled' ? 'absent'
            : item.path === null ? 'auto' : 'custom';
          const driver = agents.find(a => a.program === item.binary)?.id;
          const available = driver && models.rows.find(row => row.id === driver);
          const count = available ? models.choices.filter(p => p.driverId === driver).length : 0;
          const guide = KNOWN_AGENTS.find(a => a.binary === item.binary)?.install;
          return <Fragment key={item.binary}>
            <button type="button" data-program={item.binary} data-setting={'agent-' + item.binary} aria-expanded={current}
              aria-controls={current ? heading + '-path' : undefined} className="m-agent-list__program"
              disabled={busy || stale || dirty} onClick={() => {
                select(current ? '' : item.binary);
                setState({ client, entries: view.entries });
              }}>
              <AgentMark id={item.binary} size={18} />
              <span className="m-agent-list__name"><strong>{label}</strong>
                <small>{available ? [models.choice?.driverId === driver && !models.unavailable && (en ? 'Default' : '新对话默认'),
                  count ? (en ? count + (count === 1 ? ' profile' : ' profiles') : count + ' 个独立账号') :
                    en ? 'Program login' : '沿用程序登录'].filter(Boolean).join(' · ') : item.binary}</small>
              </span>
              <span data-missing={missing || undefined} data-program-status={kind}>{t(messages,kind)}</span>
              <Icon name={current ? 'up' : 'right'} size={14} />
            </button>
            {current && entry && <div className="m-agent-list__edit" id={heading + '-path'}>
              {driver && <AgentModels key={driver} models={models} driver={driver} accounts={accounts} disabled={busy || dirty || !!stale} />}
              {request === 'model-' + item.binary && !models.busy && (!available || models.failed) &&
                <p className="m-form__hint" role="status" data-setting={request}>{en ?
                  'No model options available. Check the program and account for this provider.' :
                  '暂时没有可选模型，请检查这个提供方的程序和账号。'}</p>}
              {guide?.status === 'reachable' && !found && <div className="m-provider-links">
                <a href={guide.url} target="_blank" rel="noopener noreferrer">{en ? 'Official setup guide' : '官方安装说明'} ↗</a>
              </div>}
              {found && <div className="m-agent-list__detail">
                <span>{found.status === 'notOnServicePath' ? t(messages,'shell') : t(messages,'found')}
                  {found.version && ' · ' + found.version}</span>
                <code dir="ltr">{found.path}</code>
              </div>}
              {missing && <div className="m-form__warning" role="alert">{t(messages, 'missing')}</div>}
              <label className="m-set-inline__field" key={entry.binary}>
                <span className="m-set-row__label">{entry.binary} · {t(messages, 'path')}</span>
                <Input dir="ltr" spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="none" maxLength={MAX_PROGRAM_PATH}
                  value={path} aria-describedby={help} aria-invalid={invalid} disabled={busy} readOnly={stale}
                  placeholder={t(messages, 'placeholder')}
                  onChange={event => setState({ client, entries: view.entries, draft: event.target.value })} />
              </label>
              <p className="m-form__hint" id={help}>{t(messages, 'trusted')}</p>
              {invalid && <span role="alert" className="m-form__warning">{t(messages, 'badPath')}</span>}
              {renderActions()}
            </div>}
          </Fragment>;
        })}
        {!!primary.length && !!more.length && <button type="button" className="m-agent-list__more"
          disabled={busy || stale || dirty} aria-expanded={expanded} onClick={()=>{
            if (expanded && entry && more.includes(entry)) {select('');setState({client,entries});}
            expand(!expanded);
          }}>
          <Icon name={expanded?'up':'right'} size={14}/>
          {t(messages,'other')} ({more.length}){extras ? ' · ' + t(messages,'found') + ' ' + extras : ''}
        </button>}
      </div> : !view.error && <span className="m-form__hint">{t(messages, 'empty')}</span>}
    {report.results && <span className="m-form__hint" role="status">{t(messages,'checked')}</span>}
    {view && !entry && renderActions()}
  </section>;
}
