import { useState } from 'react';
import { Badge, Button, Textarea } from '@marina/ui';
import { AGENT_STATUS } from '@marina/onboarding-core/messages';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { instanceMessages } from '../settings/instance-messages.ts';
import { Link } from '../../lib/router.ts';
import type { OnboardingView, ProviderChoice, ScanSummary, TransportParams } from '../../lib/transport.ts';
import { FolderField } from './FolderPicker.tsx';
import { useWelcomeText } from './messages.ts';
import { candidates, threadRoute } from './model.ts';

interface ScanProps {
  profiles: ProviderChoice[];
  summary: ScanSummary | null;
  terminal: boolean;
  busy: boolean;
  scan: () => void;
  proceed: (terminal: boolean) => void;
}

export function ScanStep({ summary, terminal, profiles, busy, scan, proceed }: ScanProps) {
  const t = useWelcomeText();
  const translate = useT();
  const lang = useLocale() === 'en' ? 'en' : 'zh';
  if (!summary) return <div className="m-welcome__stack">
    <p>{t.scanHint}</p>
    <div className="m-welcome__actions"><Button variant="primary" loading={busy} onClick={scan}>{t.scan}</Button></div>
  </div>;
  const available = candidates(summary);
  const hasChoice = !!available.length || !!profiles.length;
  const visible = summary.agents.filter(a => a.status !== 'notInstalled');
  const guides = summary.guidance.filter(item => item.install.status === 'reachable' && item.install.url.startsWith('https://'));
  return <div className="m-welcome__stack">
    <p>{hasChoice ? t.review : terminal ? t.shellHint : t.noTerminal}</p>
    {!!profiles.length && <ul className="m-welcome__agents">
      {profiles.map(row => <li key={row.id}>
        <div><strong>{row.label}</strong> <code>{row.driverId}</code></div>
        <Badge>{translate(instanceMessages, 'choose')}</Badge>
      </li>)}
    </ul>}
    {!!visible.length && <ul className="m-welcome__agents">
      {visible.map(a => <li key={a.id}>
        <div><strong>{a.label}</strong> {a.version && <code>v{a.version}</code>}</div>
        <Badge tone={a.status === 'overrideInvalid' || a.status === 'unsupportedVersion' ? 'danger' : 'neutral'}>{AGENT_STATUS[a.status][lang]}</Badge>
        <span>{available.some(item => item.id === a.id) ? t.launch : t.manual}</span>
      </li>)}
    </ul>}
    {visible.some(a => a.status === 'overrideInvalid') && <p className="m-form__warning">{t.invalidOverride}</p>}
    {visible.some(a => a.id === 'opencode' && a.status === 'unsupportedVersion') &&
      <p className="m-form__warning">{t.openCodeVersion}</p>}
    {!!guides.length && <details open={!hasChoice} className="m-welcome__guides">
      <summary>{t.guide}</summary>
      <p>{t.guideHint}</p>
      <div>{guides.map(item => <a key={item.id} href={item.install.url} target="_blank" rel="noopener noreferrer">
        {item.label} <span aria-hidden="true">↗</span>
      </a>)}</div>
    </details>}
    <div className="m-welcome__actions">
      {hasChoice && <Button variant="primary" disabled={busy} onClick={() => proceed(false)}>{t.continue}</Button>}
      {terminal && <Button variant={hasChoice ? 'secondary' : 'primary'} disabled={busy} onClick={() => proceed(true)}>{t.useTerminal}</Button>}
      <Button disabled={busy} onClick={scan}>{t.rescan}</Button>
      <Link to="/settings?section=providers">{t.location}</Link>
      <Link to="/settings?section=instances">{translate(instanceMessages, 'title')}</Link>
    </div>
  </div>;
}

interface ComposeProps {
  profiles: ProviderChoice[];
  view: OnboardingView;
  startInTerminal: boolean;
  busy: boolean;
  goBack: (step: 'project' | 'scan') => void;
  send: (p: TransportParams<'onboarding.firstMessage'>) => void;
}

export function ComposeStep({ view, profiles, startInTerminal, busy, goBack, send }: ComposeProps) {
  const t = useWelcomeText();
  const translate = useT();
  const [text, edit] = useState('');
  const [path, setPath] = useState(view.workingDirectory);
  const project = view.state?.project.path;
  const agents = view.state?.scan ? candidates(view.state.scan) : [];
  const [driver, choose] = useState((startInTerminal && view.terminal ? 'terminal' : agents[0]?.id) ?? '');
  const profile = profiles.find(row => 'instance:' + row.id === driver);
  const unavailable = driver.startsWith('instance:') && !profile;
  const terminal = driver === 'terminal';
  if (view.pendingThreadId) return <div className="m-welcome__stack">
    <p role="alert">{t.pending}</p>
    <Link to={threadRoute(view.pendingThreadId)}>{t.resume}</Link>
  </div>;
  return <div className="m-welcome__stack">
    {project ? <div className="m-welcome__selection">
      <strong>{t.workDir}</strong>
      <code dir="auto">{project}</code>
    </div> : <FolderField value={path} set={setPath} label={t.workDir} disabled={busy} />}
    <label>{t.driver}
      <select className="m-select" value={driver} disabled={busy} onChange={ev => choose(ev.target.value)}>
        {!driver && <option value="" disabled>{t.driver}</option>}
        {unavailable && <option value={driver} disabled>{translate(instanceMessages, 'changed')}</option>}
        {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.label}</option>)}
        {!!profiles.length && <optgroup label={translate(instanceMessages, 'title')}>
          {profiles.map(row => <option key={row.id} value={'instance:' + row.id}>{row.label} · {row.driverId}</option>)}
        </optgroup>}
        {view.terminal && <option value="terminal">{t.terminal}</option>}
      </select>
    </label>
    {!terminal && driver && <>
      <label>{t.message}
        <Textarea value={text} maxLength={65536} disabled={busy} onChange={ev => edit(ev.target.value)} rows={4} placeholder={t.example} />
      </label>
      <div className="m-welcome__note"><Badge tone="success">{t.verified}</Badge><p>{t.direct}</p></div>
    </>}
    {terminal ? <p>{t.shellHint}</p> : !driver && !profiles.length && !view.terminal && <p>{t.noTerminal}</p>}
    {unavailable && <p role="alert">{translate(instanceMessages, 'changed')}</p>}
    <div className="m-welcome__actions">
      <Button variant="primary" disabled={busy || !driver || unavailable || !(project || path.trim()) || (!terminal && !text.trim())}
        onClick={() => send({
          ...(profile ? { providerInstanceId: profile.id } : { driverId: driver }),
          mode: 'supervised', ...(project ? { projectRoot: project } : { cwd: path }),
          ...(terminal ? { text: '', confirmTerminal: true } : { text }),
        })}>{terminal ? t.shell : t.send}</Button>
      <Button disabled={busy} onClick={() => goBack('project')}>{t.changeProject}</Button>
      <Button disabled={busy} variant="ghost" onClick={() => goBack('scan')}>{t.changeAgent}</Button>
    </div>
  </div>;
}
