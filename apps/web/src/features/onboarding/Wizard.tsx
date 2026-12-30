import { openChatLink } from '../threads/new/chat-entry.ts';
import { useEffect, useRef, useState } from 'react';
import { Button, Spinner } from '@marina/ui';
import { STEP_TITLE } from '@marina/onboarding-core/messages';
import { useTransport, useTransportStatus } from '../../app/transport.tsx';
import { useLocale } from '../../lib/i18n/index.ts';
import { Link, navigate } from '../../lib/router.ts';
import type { OnboardingView } from '../../lib/transport.ts';
import { toTransportError, useTransportCall } from '../threads/shared/hooks.ts';
import { ScanStep, ComposeStep } from './AgentSteps.tsx';
import { useWelcomeText } from './messages.ts';
import { candidates, currentStep, errorKey, isHost, order, threadRoute } from './model.ts';
import { ProjectStep } from './ProjectStep.tsx';
import './welcome.css';

export default function Wizard() {
  const client = useTransport();
  const online = useTransportStatus() === 'online';
  const t = useWelcomeText();
  const lang = useLocale() === 'en' ? 'en' : 'zh';
  const [view, update] = useState<OnboardingView | null>(null);
  const [results, showResults] = useState(false);
  const [terminal, startTerminal] = useState(false);
  const [pending, setPending] = useState<'loading' | 'working' | 'running' | 'cloneBusy' | null>('loading');
  const [issue, setIssue] = useState<ReturnType<typeof errorKey> | null>(null);
  const [read, reload] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const active = useRef(false);
  const saving = useRef(false);
  const step = view && currentStep(view, results);
  const busy = pending !== null || !online;
  const summary = view?.state?.scan ?? null;
  const profiles = useTransportCall('provider.instances', {}, [view?.revision],
    !!summary && online && isHost(client) && client.supports('provider.instances'));
  const choices = profiles.data?.instances ?? [];
  const revision = view?.revision;
  const sentThread = view?.state?.firstMessage.threadId;

  useEffect(() => {
    if (!online || !isHost(client)) {
      setPending(null);
      setIssue('disconnected');
      return;
    }
    let current = true;
    active.current = true;
    setPending('loading');
    setIssue(null);
    void client.call('onboarding.get', {}).then(data => {
      if (current) { update(data); if (data.next !== 'project') showResults(false); }
    }).catch(error => { if (current) setIssue(errorKey(toTransportError(error))); })
      .finally(() => { if (current) setPending(null); });
    return () => { active.current = current = false; };
  }, [client, read, online]);
  useEffect(() => {
    if (view) heading.current?.focus();
  }, [step, !!view]);

  async function apply(task: () => Promise<OnboardingView>, action: 'working' | 'running' | 'cloneBusy' = 'working',
    leave?: (data: OnboardingView) => string) {
    if (busy || saving.current || !active.current || !isHost(client)) return;
    saving.current = true;
    setPending(action);
    setIssue(null);
    try {
      const data = await task();
      if (!active.current || !isHost(client)) return;
      update(data);
      showResults(action === 'running');
      if (leave) navigate(leave(data), { replace: true });
    } catch (error) {
      const key = errorKey(toTransportError(error));
      if (active.current) setIssue(key);
      // 建线程和发送分别提交。失败后读回进度，保留原输入，并让用户能直接检查已建线程。
      if (active.current && view?.next === 'firstMessage' && isHost(client)) {
        const latest = await client.call('onboarding.get', {}).catch(() => null);
        if (active.current && latest) {
          update(latest);
          if (latest.pendingThreadId || latest.next === null) setIssue(null);
        }
      }
    } finally {
      saving.current = false;
      if (active.current) setPending(null);
    }
  }

  function start() {
    void apply(async () => {
      let next = revision;
      if (view?.next === 'disclose') {
        const ack = await client.call('onboarding.acknowledge', { revision });
        if (!active.current || !isHost(client)) return ack;
        update(ack);
        next = ack.revision;
      }
      return client.call('onboarding.scan', { revision: next });
    }, 'running');
  }

  function back(step: 'project' | 'scan') {
    void apply(() => client.call('onboarding.back', { step, revision }));
  }
  const title = !view ? t.loading : !step ? t.setupDone
    : step === 'disclose' ? t.title
    : step === 'scan' && summary ? (candidates(summary).length || choices.length ? t.found : t.none)
    : step === 'project' ? t.project : step === 'firstMessage' ? t.compose : STEP_TITLE[step][lang];
  const current = step ? order.indexOf(step) : order.length;

  return <div className="m-welcome">
    <header className="m-welcome__top">
      <span>{t.name}</span>
      {view && step && <Button size="sm" variant="ghost" disabled={busy}
        onClick={() => void apply(() => client.call('onboarding.dismiss', { revision }), 'working', () => '/inbox')}>{t.later}</Button>}
    </header>
    {view && <ol className="m-welcome__steps" aria-label={t.progress}>
      {order.map((id, index) => <li key={id} aria-current={id === step ? 'step' : undefined} data-done={index < current}>
        <span aria-hidden="true">{index < current ? '✓' : index + 1}</span>{STEP_TITLE[id][lang]}
      </li>)}
    </ol>}
    <div className="m-welcome__body" aria-busy={busy}>
      <h1 tabIndex={-1} ref={heading}>{title}</h1>
      {view && step === 'disclose' && <>
        <p>{t.subtitle}</p>
        <div className="m-welcome__notices">
          {view.disclosure.map(item => <section key={item.id}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
              strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {item.id === 'dataLocation' ? <path d="M3 7l3-4h12l3 4v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 8h18M9 12h6" />
                : item.id === 'noTelemetry' ? <path d="M12 2 3.5 6v5c0 5 4 9 8.5 11 4.5-2 8.5-6 8.5-11V6Zm-4 10 3 3 5-6" />
                : <path d="M12 2v10m-5-7a9 9 0 1 0 10 0" />}
            </svg>
            <div><h2>{item.title[lang]}</h2><p>{item.body[lang]}</p></div>
          </section>)}
        </div>
        <div className="m-welcome__actions"><Button variant="primary" disabled={busy} onClick={start}>{t.start} →</Button></div>
      </>}
      {view && step === 'scan' && <ScanStep summary={summary} profiles={choices} terminal={view.terminal} busy={busy || profiles.loading} scan={start}
        proceed={useTerminal => { startTerminal(useTerminal); showResults(false); setIssue(null); }} />}
      {view && step === 'project' && <ProjectStep busy={busy}
        open={path => void apply(() => client.call('onboarding.openProject', { path, revision }))}
        clone={params => void apply(() => client.call('onboarding.cloneProject', { ...params, revision }), 'cloneBusy')}
        skip={() => void apply(() => client.call('onboarding.skipProject', { reason: 'temporary', revision }))}
        back={() => { showResults(true); setIssue(null); }} />}
      {view && step === 'firstMessage' && <ComposeStep view={view} profiles={choices} startInTerminal={terminal} busy={busy || profiles.loading} goBack={back}
        send={params => void apply(() => client.call('onboarding.firstMessage', { ...params, revision }), 'working',
          data => data.state?.firstMessage.threadId ? threadRoute(data.state.firstMessage.threadId) : '/threads')} />}
      {view && !step && <>
        <p>{t.done}</p>
        <div className="m-welcome__actions">
          {sentThread && <Button variant="primary" onClick={() => navigate(threadRoute(sentThread))}>{t.openThread}</Button>}
          <Link to="/threads?new=1" onClick={openChatLink}>{t.newThread}</Link><Link to="/inbox">{t.inbox}</Link>
        </div>
      </>}
      {pending && <div className="m-welcome__note" role="status"><Spinner />{t[pending]}</div>}
      {issue && <div role="alert" className="m-error">{t[issue]}
        <Button size="sm" disabled={busy} onClick={() => reload(n => n + 1)}>{t.retry}</Button>
        <Link to="/diagnostics">{t.diagnostics}</Link>
      </div>}
    </div>
  </div>;
}
