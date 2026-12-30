import { useState } from 'react';
import { Button, Input } from '@marina/ui';
import type { TransportParams } from '../../lib/transport.ts';
import { useTransportCall } from '../threads/shared/hooks.ts';
import { FolderField } from './FolderPicker.tsx';
import { useWelcomeText } from './messages.ts';

interface Props {
  busy: boolean;
  open: (path: string) => void;
  clone: (params: TransportParams<'onboarding.cloneProject'>) => void;
  skip: () => void;
  back: () => void;
}

export function ProjectStep({ busy, open, clone, skip, back }: Props) {
  const t = useWelcomeText();
  const [cloning, switchTo] = useState(false);
  const [location, setLocation] = useState('');
  const [parent, setParent] = useState('');
  const [url, setUrl] = useState('');
  const [ref, setRef] = useState('');
  const [depth, setDepth] = useState('');
  const recent = useTransportCall('project.list', {}, []).data?.projects.slice(0, 6) ?? [];
  const ready = !busy && (cloning ? url.trim() && parent : location);

  return <div className="m-welcome__stack">
    <div role="group" aria-label={t.project} className="m-welcome__tabs">
      <button type="button" disabled={busy} aria-pressed={!cloning} onClick={() => switchTo(false)}>{t.local}</button>
      <button type="button" disabled={busy} aria-pressed={cloning} onClick={() => switchTo(true)}>{t.clone}</button>
    </div>
    {cloning && <label>{t.remote}
      <Input value={url} disabled={busy} onChange={event => setUrl(event.target.value)} maxLength={4096}
        placeholder={t.placeholder} autoComplete="off" spellCheck={false} />
    </label>}
    <FolderField disabled={busy} label={cloning ? t.parentDir : t.projectPath} value={cloning ? parent : location}
      set={cloning ? setParent : setLocation} />
    {!cloning && !!recent.length && <label>{t.recent}
      <select className="m-select" disabled={busy} value={recent.some(item => item.root === location) ? location : ''}
        onChange={event => setLocation(event.target.value)}>
        <option value="">—</option>
        {recent.map(item => <option key={item.id} value={item.root}>{item.title} · {item.root}</option>)}
      </select>
    </label>}
    {cloning && <details>
      <summary>{t.options}</summary>
      <div className="m-welcome__pair">
        <label>{t.ref}<Input value={ref} disabled={busy} onChange={event => setRef(event.target.value)} maxLength={255} /></label>
        <label>{t.depth}<Input type="number" value={depth} disabled={busy} onChange={event => setDepth(event.target.value)}
          min={1} max={1000000} step={1} /></label>
      </div>
    </details>}
    <p>{cloning ? t.remoteHint : t.projectHint}</p>
    <div className="m-welcome__actions">
      <Button variant="primary" disabled={!ready} onClick={() => cloning
        ? clone({ remote: url.trim(), parentDir: parent, ...(ref.trim() ? { ref: ref.trim() } : {}), ...(depth ? { depth: Number(depth) } : {}) })
        : open(location)}>{cloning ? t.clone : t.open}</Button>
      <Button disabled={busy} onClick={back}>{t.back}</Button>
    </div>
    <div className="m-welcome__alternative">
      <Button variant="ghost" disabled={busy} onClick={skip}>{t.temp}</Button><p>{t.tempHint}</p>
    </div>
  </div>;
}
