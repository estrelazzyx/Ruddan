import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@marina/ui';
import { useTransport, useTransportStatus } from '../../app/transport.tsx';
import { useT, type Translate } from '../../lib/i18n/index.ts';
import { formatHref, Link } from '../../lib/router.ts';
import { useInboxEnvironments } from '../inbox/InboxEnvironments.tsx';
import { settingsMessages as settings } from './messages.ts';
import { ruleMessages as messages } from './rule-messages.ts';
import { IDLE_CHOICES } from './idle-choices.ts';
import { readRules, reviewRules, ruleChange, ruleTargets, type Rule, type RuleRow, type Target, type Value } from './environment-rules.ts';
import './environment-rules.css';

const fields = { newThreadsUseWorktree: 'worktreeDefault', idleReclaimMs: 'idleReclaim' };

function display(t: Translate, value: Value) {
  if (typeof value === 'boolean') return t(messages, value ? 'on' : 'off');
  if (value === null) return t(settings, 'idleNever');
  if (value % 60_000) return t(messages, 'millis', { ms: value });
  return t(settings, 'idleMinutes', { minutes: value / 60_000 });
}

function HostName({ target }: { target: Target }) {
  const t = useT();
  return <span className="m-set-row__text">
    <bdi className="m-set-row__label">{target.name ?? t(settings, 'envTitle')}</bdi>
    <bdi className="m-set-row__hint">{target.address}</bdi>
  </span>;
}

function CurrentValues({ target }: { target: Target }) {
  const t = useT();
  const [request, refresh] = useState(0);
  const [state, setState] = useState<{ target: Target; request: number; values: Awaited<ReturnType<typeof readRules>> }>();
  useEffect(() => {
    let active = true;
    void readRules(target).catch(() => null).then(values => { if (active) setState({ target, request, values }); });
    return () => { active = false; };
  }, [target, request]);
  const values = state?.target === target && state.request === request ? state.values : undefined;
  return <div className="m-rules__values">
    {values ? <dl data-current aria-live="polite">
      <dt>{t(settings, 'worktreeDefault')}</dt><dd>{display(t, values.worktree)}</dd>
      <dt>{t(settings, 'idleReclaim')}</dt><dd>{display(t, values.idle)}</dd>
    </dl> : <p role="status">{values === null ? t(settings, 'loadFailed') : t(messages, 'reading')}</p>}
    <Button size="sm" disabled={values === undefined} onClick={() => refresh(n => n + 1)}>{t(messages, 'refresh')}</Button>
  </div>;
}

function RuleResults({ rows, done, all }: { rows: RuleRow[]; done: boolean; all: boolean }) {
  const t = useT();
  const applied = rows.filter(row => row.status === 'applied').length;
  const failed = rows.filter(row => ['rejected', 'readFailed', 'different'].includes(row.status)).length;
  const uncertain = rows.filter(row => row.status === 'unconfirmed').length;
  const skipped = rows.length - applied - failed - uncertain;
  return <>
    <ul className="m-rules__list">
      {rows.map(({ target, status, value }) =>
        <li key={target.id} className="m-rules__item" data-result={status}>
          <HostName target={target} />
          {value !== undefined && <span>{t(messages, done && status !== 'saving' && status !== 'unsupported' ? 'effective' : 'before')} · {display(t, value)}</span>}
          <span className="m-rules__status">{t(messages, status)}</span>
          {all && status === 'unconfirmed' && <Link to={formatHref('/settings', { env: target.id })}>{t(messages, 'inspect')}</Link>}
        </li>)}
    </ul>
    {done && !rows.some(row => row.status === 'saving') &&
      <p role="status">{t(messages, 'summary', { applied, skipped, failed, uncertain })}</p>}
  </>;
}

/** 独立的设置目标页。确认前只读取已选主机的规则，不挂载主环境的设置表单。 */
export function EnvironmentRules({ env }: { env: string }) {
  const t = useT();
  const root = useTransport();
  // 单独打开本页时普通设置表单未挂载，主环境断线也须立即重算可选项。
  const rootState = useTransportStatus();
  const links = useInboxEnvironments();
  const [picked, setPicked] = useState<Target[]>([]);
  const [field, setField] = useState<Rule>('newThreadsUseWorktree');
  const [input, setInput] = useState('');
  const [rows, setRows] = useState<RuleRow[]>([]);
  const [step, setStep] = useState<'choose' | 'review' | 'result'>('choose');
  const plan = useRef<ReturnType<typeof reviewRules> | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => () => plan.current?.close(), []);
  useLayoutEffect(() => { if (step !== 'choose') heading.current?.focus(); }, [step]);

  const targets = useMemo(() => links ? ruleTargets(links.directory, root, env) : [], [links, root, rootState, env]);
  const editable = targets.filter(target => !target.availability());
  const selected = picked.filter(target => !target.availability() &&
    editable.some(item => item.id === target.id && item.client === target.client));
  const change = ruleChange(field, input);
  const ready = rows.filter(row => row.status === 'ready').length;
  const saving = rows.some(row => row.status === 'saving');
  const title = step !== 'choose' ? step : env !== 'all' ? 'current' : editable.length ? 'choose' : 'available';

  const review = () => {
    if (!links || !change || !selected.length || plan.current) return;
    plan.current = reviewRules(links.directory, selected, change, setRows);
    setStep('review');
  };
  const reset = () => {
    plan.current?.close();
    plan.current = null;
    if (step === 'result') { setPicked([]); setInput(''); }
    setRows([]);
    setStep('choose');
    heading.current?.focus();
  };

  return <section className="m-settings__group m-rules" data-step={step} aria-labelledby="rule-heading">
    <h2 id="rule-heading" tabIndex={-1} ref={heading}>{t(messages, title)}</h2>
    {(step !== 'choose' || editable.length > 0) &&
      <p className="m-form__hint">{t(messages, env === 'all' ? 'scope' : 'singleScope')}</p>}
    {step === 'choose' ? <>
      {links?.storageFailed && <p role="alert">{t(messages, 'storage')}</p>}
      {links?.loading ? <p role="status">{t(settings, 'batchLoading')}</p> : !targets.length ?
        <p role="status" data-unavailable>{t(messages, 'missing')}</p> :
        <>
          {targets.length > 1 && <label className="m-rules__check">
            <input type="checkbox" data-all checked={!!editable.length && selected.length === editable.length}
              disabled={!editable.length} onChange={event => setPicked(event.target.checked ? editable : [])} />
            {t(messages, 'selectAll')}
          </label>}
          <ul className="m-rules__list">
            {targets.map(target => {
              const issue = target.availability();
              return <li className="m-rules__item" key={target.id} data-access={issue ?? 'editable'}>
                <label className="m-rules__check">
                  <input type="checkbox" disabled={!!issue} checked={selected.some(item => item.id === target.id)}
                    onChange={event => setPicked(event.target.checked ? [...selected, target] : selected.filter(item => item.id !== target.id))} />
                  <HostName target={target} />
                </label>
                {issue && <span className="m-set-row__hint">{t(messages, issue === 'readOnly' ? 'cannotWrite' : 'disconnected')}</span>}
                {env === 'all' && <Link aria-label={t(messages, 'viewHost', { address: target.address })}
                  to={formatHref('/settings', { env: target.id })}>{t(messages, 'only')}</Link>}
                {env !== 'all' && issue !== 'unavailable' && target.client.supports('settings.get') &&
                  <CurrentValues target={target} />}
              </li>;
            })}
          </ul>
          {!!editable.length && <>
            <p className="m-form__hint" role="status">{t(messages, 'selected', { count: selected.length })}</p>
            <label className="m-set-inline__field">
              <span className="m-set-row__label">{t(messages, 'rule')}</span>
              <select className="m-select" value={field} onChange={event => {
                setField(event.target.value === 'idleReclaimMs' ? 'idleReclaimMs' : 'newThreadsUseWorktree');
                setInput('');
              }}>
                {Object.entries(fields).map(([key, text]) => <option key={key} value={key}>{t(settings, text)}</option>)}
              </select>
              <span className="m-set-row__hint">{t(settings, field === 'idleReclaimMs' ? 'idleHint' : 'worktreeDefaultHint')}</span>
            </label>
            <label className="m-set-inline__field">
              <span className="m-set-row__label">{t(messages, 'next')}</span>
              <select className="m-select" value={input} onChange={event => setInput(event.target.value)}>
                <option value="">{t(messages, 'pick')}</option>
                {field === 'newThreadsUseWorktree' ? <>
                  <option value="on">{t(messages, 'on')}</option>
                  <option value="off">{t(messages, 'off')}</option>
                </> : <>
                  {IDLE_CHOICES.map(n => <option key={n} value={n}>{display(t, n * 60_000)}</option>)}
                  <option value="never">{t(settings, 'idleNever')}</option>
                </>}
              </select>
            </label>
            <Button variant="primary" data-preview disabled={!change || !selected.length} onClick={review}>
              {t(messages, 'preview')}
            </Button>
          </>}
        </>}
      <Link to="/inbox?section=hosts">{t(messages, 'connect')}</Link>
    </> : change && <>
      <div className="m-set-row__text">
        <strong>{t(settings, fields[field])}</strong>
        <span>{t(messages, 'next')} · {display(t, change.value)}</span>
      </div>
      <RuleResults rows={rows} done={step === 'result'} all={env === 'all'} />
      <div className="m-set-inline">
        <Button data-reset disabled={saving} onClick={reset}>
          {step === 'review' ? t(settings, 'cancel') :
            t(messages, env !== 'all' && rows[0]?.status === 'unconfirmed' ? 'inspect' : 'reset')}
        </Button>
        {step === 'review' && <Button variant="primary" data-confirm
          disabled={!ready || rows.some(row => row.status === 'reading')} onClick={() => {
            setStep('result');
            void plan.current?.confirm();
          }}>{t(messages, 'confirm', { count: ready })}</Button>}
      </div>
    </>}
  </section>;
}
