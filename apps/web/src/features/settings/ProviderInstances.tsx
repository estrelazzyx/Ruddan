import { useId, useRef, useState, type FormEvent } from 'react';
import { Button, Input, Textarea } from '@marina/ui';
import { useGuestIntent, useRemoteSession, useTransport, useTransportStatus } from '../../app/transport.tsx';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import type { ProviderInstanceCheck, ProviderInstanceSettings, Transport } from '../../lib/transport.ts';
import { Link, useLocation } from '../../lib/router.ts';
import { canManageBots } from './bots/available.ts';
import { canManageTriggers } from './triggers/available.ts';
import { canManagePaths } from './provider-path.ts';
import { useSectionFocus } from '../../lib/section-focus.ts';
import { toTransportError, useTransportCall } from '../threads/shared/hooks.ts';
import { instanceMessages as m } from './instance-messages.ts';
import { useActiveSection } from '../../app/shell/SectionNav.tsx';
import { AgentMark } from '../../app/shell/Icon.tsx';
import { agents, canManageInstances, instanceDraft, parseDraft } from './provider-instance.ts';
import './provider-instance.css';

type Profile = ProviderInstanceSettings;
type Draft = ReturnType<typeof instanceDraft>;
type Editor = { original?: Profile; draft: Draft };
type Check = { revision: number; result: ProviderInstanceCheck };

export function ProviderInstances() {
  const client = useTransport();
  const status = useTransportStatus();
  const session = useRemoteSession();
  const guest = useGuestIntent();
  if (status !== 'online' || session || !canManageInstances(client, guest)) return null;
  const host = 'environmentId' in client ? String(client.environmentId) : '';
  return <ProfileSettings key={host} host={host} client={client} />;
}

function ProfileSettings({ client, host }: { client: Transport; host: string }) {
  const t = useT();
  const locale = useLocale();
  const title = useId();
  const heading = useSectionFocus<HTMLHeadingElement>('instances');
  const active = useActiveSection();
  const list = useTransportCall('provider.instanceSettings', {}, [host], !active || active === 'instances');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [issue, setIssue] = useState('');
  const [message, setMessage] = useState('');
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [login, setLogin] = useState<{ id: string; revision: number; command: string } | null>(null);
  const [pending, setPending] = useState('');
  const locked = useRef(false);
  const rows = list.data?.instances ?? [];
  const { query } = useLocation();
  const filter = agents.find(agent => agent.id === query.get('agent') && agent.program);
  const shown = filter ? rows.filter(row => row.driverId === filter.id) : rows;
  const original = editor?.original;
  const current = rows.find(row => row.id === original?.id);
  const inUse = current?.usedByTrigger ? 'triggerAccount' : current?.usedByBot ? 'botAccount' : null;
  const stale = !!original && !!list.data && (original.updatedAt !== current?.updatedAt || !!inUse);
  const busy = !!pending || list.loading || list.refreshing;
  const clear = () => { setIssue(''); setMessage(''); };
  const edit = (row?: Profile) => {
    clear();
    setLogin(null);
    const draft = instanceDraft(row);
    if (!row && filter) Object.assign(draft, { driverId: filter.id, program: filter.program });
    setEditor({ original: row, draft });
  };

  async function run(id: string, task: () => Promise<void>) {
    if (locked.current || busy || !canManageInstances(client, false) ||
        ('environmentId' in client && String(client.environmentId) !== host)) return;
    locked.current = true;
    clear();
    setPending(id);
    try { await task(); }
    catch (error) {
      const e = toTransportError(error);
      if (e.code === 'conflict') list.reload();
      setIssue(e.code === 'unsupported' && id.startsWith('signin:') ? t(m, 'signInUnsupported')
        : e.code === 'outcome_unknown' ? t(m, 'uncertain') : e.code === 'not_found' ? t(m, 'missing')
        : locale === 'zh-CN' && ['invalid_params', 'conflict'].includes(e.code) ? e.message
        : t(m, e.code === 'conflict' ? 'conflict' : 'failed'));
    } finally { locked.current = false; setPending(''); }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!editor || stale) return;
    const parsed = parseDraft(editor.draft);
    if (!parsed.ok) { setIssue(t(m, parsed.issue)); return; }
    void run('save', async () => {
      const config = parsed.config;
      await client.call('provider.saveInstance', original
        ? { config, id: original.id, expectedUpdatedAt: original.updatedAt } : { config });
      setEditor(null);
      setMessage(t(m, 'saved'));
      list.reload();
    });
  }

  function probe(row: Profile) {
    void run(row.id, async () => {
      const result = await client.call('provider.probeInstance', { id: row.id, refresh: true });
      setChecks(old => ({ ...old, [row.id]: { revision: row.updatedAt, result } }));
    });
  }

  function remove(row: Profile) {
    if (row.referenced || !window.confirm(t(m, 'removeConfirm', { name: row.label }))) return;
    void run('remove', async () => {
      await client.call('provider.removeInstance', { id: row.id, expectedUpdatedAt: row.updatedAt });
      setMessage(t(m, 'removed'));
      list.reload();
    });
  }

  function signIn(row: Profile) {
    setLogin(null);
    void run('signin:' + row.id, async () => {
      const { command } = await client.call('provider.signInCommand', { id: row.id, expectedUpdatedAt: row.updatedAt });
      setLogin({ id: row.id, revision: row.updatedAt, command });
    });
  }

  return <section className="m-settings__group m-profiles" aria-labelledby={title} aria-busy={busy}>
    <div className="m-profiles__head">
      <h2 data-section="instances" id={title} ref={heading} tabIndex={-1}>{t(m, 'title')}</h2>
      {!editor && <Button size="sm" variant="primary" disabled={busy || !!list.error} onClick={() => edit()}>{t(m, 'add')}</Button>}
    </div>
    {filter && !editor && <div className="m-provider-links" data-filter-accounts={filter.id}>
      <strong>{filter.name}</strong>
      <Link to="/settings?panel=instances">{locale === 'en' ? 'All accounts' : '全部账号'}</Link>
      {canManagePaths(client, false) && <Link to={'/settings?panel=providers&setting=agent-' + filter.program}>
        {locale === 'en' ? 'Back to provider' : '返回提供方'}</Link>}
    </div>}
    <p className="m-form__hint">{t(m, 'intro')}</p>
    {list.loading && <span role="status" className="m-form__hint">{t(m, 'loading')}</span>}
    {!list.loading && !list.error && !editor && !shown.length && <p className="m-form__hint">{filter
      ? locale === 'en' ? 'No separate account for ' + filter.name + '. New chats can use the program login.' :
        filter.name + ' 暂无独立账号。新对话可以沿用程序登录。'
      : t(m, 'empty')}</p>}
    {!editor && shown.map(row => {
      const check = checks[row.id];
      const result = check?.revision === row.updatedAt ? check.result : undefined;
      const flags = result && Object.keys(result.supports).filter(key => result.supports[key]);
      const command = login?.id === row.id && login.revision === row.updatedAt ? login.command : null;
      const manageBots = row.usedByBot && canManageBots(client);
      const manageTriggers = row.usedByTrigger && canManageTriggers(client);
      return <article key={row.id} className="m-profiles__row" aria-label={row.label}>
        <div className="m-set-row__text">
          <strong className="m-set-row__label m-profiles__label"><AgentMark id={row.driverId} size={17} />{row.label}</strong>
          <span className="m-set-row__hint">{agents.find(a => a.id === row.driverId)?.name ?? row.driverId}
            {' · '}{t(m, 'limitInfo', { count: row.maxConcurrentTurns })}{row.referenced && !row.usedByTrigger && !row.usedByBot && ' · ' + t(m, 'referenced')}
            {row.usedByTrigger && ' · ' + t(m, 'triggerAccount')}
            {row.usedByBot && ' · ' + t(m, 'botAccount')}</span>
          {(manageBots || manageTriggers) && <div className="m-provider-links">
            {manageBots && <Link to="/settings?panel=bots">{locale === 'en' ? 'Manage bots' : '管理机器人'}</Link>}
            {manageTriggers && <Link to="/settings?panel=triggers">{locale === 'en' ? 'Manage schedules' : '管理定时任务'}</Link>}
          </div>}
        </div>
        <div className="m-profiles__buttons" role="group" aria-label={t(m, 'actions', { name: row.label })}>
          <Button size="sm" disabled={busy} loading={pending === row.id} onClick={() => probe(row)}>{t(m, 'probe')}</Button>
          <Button size="sm" disabled={busy || row.usedByTrigger || row.usedByBot} onClick={() => edit(row)}>{t(m, 'edit')}</Button>
          {!row.referenced && <Button size="sm" variant="ghost" disabled={busy} onClick={() => remove(row)}>{t(m, 'remove')}</Button>}
        </div>
        {result && <div className="m-profiles__check" role="status">
          <span>{result.version ? t(m, 'version', { value: result.version }) : t(m, 'noVersion')}</span>
          <time dateTime={new Date(result.checkedAt).toISOString()}>{new Date(result.checkedAt).toLocaleString(locale)}</time>
          {!!flags?.length && <div>{t(m, 'flags')} {flags.map(flag => <code key={flag}>{flag}</code>)}</div>}
        </div>}
        <details>
          <summary>{t(m, 'loginFolder')}</summary>
          <code dir="ltr">{row.dataDir}</code>
          <p className="m-form__hint">{t(m, 'account')}</p>
          {row.driverId !== 'acp' && client.supports('provider.signInCommand') &&
            <Button size="sm" disabled={busy} loading={pending === 'signin:' + row.id} aria-expanded={!!command}
              onClick={() => command ? setLogin(null) : signIn(row)}>{t(m, command ? 'hideSignIn' : 'signIn')}</Button>}
          {command && <SignInCommand command={command} />}
        </details>
      </article>;
    })}
    {editor && <form className="m-profiles__editor" onSubmit={submit}>
      <ProfileFields original={original} draft={editor.draft} disabled={busy || stale}
        change={draft => { setEditor({ original, draft }); setIssue(''); }} />
      <div className="m-profiles__buttons">
        <Button type="submit" size="sm" variant="primary" loading={pending === 'save'} disabled={busy || stale || !!list.error}>{t(m, 'save')}</Button>
        <Button type="button" size="sm" disabled={busy} onClick={() => { clear(); setEditor(null); }}>{t(m, 'cancel')}</Button>
      </div>
    </form>}
    {(issue || stale || list.error) && <div role="alert" className="m-error">
      {stale ? t(m, inUse ?? 'conflict') : issue || t(m, 'failedList')}
    </div>}
    {message && <span className="m-form__hint" role="status">{message}</span>}
    {(!editor || issue || stale || list.error) && <div className="m-profiles__head">
      <span className="m-set-row__hint">{t(m, 'host')}</span>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => { clear(); setLogin(null); setEditor(null); list.reload(); }}>
        {t(m, editor ? 'discard' : 'refresh')}
      </Button>
    </div>}
  </section>;
}

function SignInCommand({ command }: { command: string }) {
  const t = useT();
  const [notice, setNotice] = useState<'copied' | 'copyManually' | null>(null);
  async function copy() {
    try { await navigator.clipboard.writeText(command); setNotice('copied'); }
    catch { setNotice('copyManually'); }
  }
  return <div className="m-profiles__login">
    <p className="m-form__hint">{t(m, 'signInHelp')}</p>
    <code dir="ltr" tabIndex={0}>{command}</code>
    <div className="m-profiles__buttons">
      <Button size="sm" onClick={copy}>{t(m, 'copy')}</Button>
      {notice && <span role="status">{t(m, notice)}</span>}
    </div>
  </div>;
}

function ProfileFields({ original, draft, disabled, change }: {
  original?: Profile; draft: Draft; disabled: boolean; change: (next: Draft) => void;
}) {
  const t = useT();
  const field = (key: keyof Draft) => ({
    disabled, value: draft[key], autoComplete: 'off', spellCheck: false,
    onChange: (event: { target: { value: string } }) => change({ ...draft, [key]: event.target.value }),
  });
  return <>
    <div className="m-profiles__pair">
      <label className="m-set-inline__field"><span className="m-set-row__label">{t(m, 'name')}</span>
        <Input required autoFocus maxLength={72} placeholder={t(m, 'placeholder')} {...field('label')} />
      </label>
      <label className="m-set-inline__field"><span className="m-set-row__label">{t(m, 'driver')}</span>
        <select className="m-select" value={draft.driverId} disabled={disabled || !!original} onChange={event => {
          const driverId = event.target.value;
          const program = agents.find(a => a.id === driverId)?.program ?? '';
          change({ ...draft, driverId, program });
        }}>
          {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select>
      </label>
    </div>
    <label className="m-set-inline__field"><span className="m-set-row__label">{t(m, 'program')}</span>
      <Input required dir="ltr" maxLength={1024} {...field('program')} />
      <span className="m-set-row__hint">{t(m, 'trusted')}</span>
    </label>
    {!original && <p className="m-form__hint">{t(m, 'separate')}</p>}
    <details>
      <summary>{t(m, 'advanced')}</summary>
      <label className="m-set-inline__field"><span className="m-set-row__label">{t(m, 'folder')}</span>
        <Input dir="ltr" maxLength={4096} readOnly={!!original} placeholder={t(m, 'automatic')} {...field('home')} />
        <span className="m-set-row__hint">{t(m, original ? 'account' : 'folderHint')}</span>
      </label>
      <label className="m-set-row">
        <span className="m-set-row__text"><span className="m-set-row__label">{t(m, 'limit')}</span>
          <span className="m-set-row__hint">{t(m, 'range')}</span>
        </span>
        <Input required className="m-set-row__number" type="number" min={1} max={64} step={1} {...field('limit')} />
      </label>
      <p className="m-form__warning">{t(m, 'nonSecret')}</p>
      <label className="m-set-inline__field"><span className="m-set-row__label">{t(m, 'args')}</span>
        <Textarea dir="ltr" rows={3} {...field('args')} />
      </label>
      <label className="m-set-inline__field"><span className="m-set-row__label">{t(m, 'env')}</span>
        <Textarea dir="ltr" rows={3} {...field('env')} />
      </label>
    </details>
    {original && <p className="m-form__hint">{t(m, 'snapshot')}</p>}
  </>;
}
