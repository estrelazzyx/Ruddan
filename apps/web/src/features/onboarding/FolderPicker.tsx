import { useEffect, useState } from 'react';
import { Button, Dialog, Input, Spinner } from '@marina/ui';
import { useTransport } from '../../app/transport.tsx';
import type { FolderList } from '../../lib/transport.ts';
import { useWelcomeText } from './messages.ts';
import './FolderPicker.css';
import { isHost, joinFolder } from './model.ts';

interface Props {
  value: string;
  label: string;
  disabled: boolean;
  set: (path: string) => void;
}

export function FolderField({ value, label, disabled, set }: Props) {
  const t = useWelcomeText();
  const client = useTransport();
  const [open, show] = useState(false);
  return <>
    <div className="m-welcome__path">
      <label>{label}
        <Input value={value} required autoComplete="off" spellCheck={false} disabled={disabled} maxLength={4096}
          onChange={event => set(event.target.value)} placeholder={t.pathHint} />
      </label>
      {client.supports('onboarding.folders') && <Button disabled={disabled} onClick={() => show(true)}>{t.browse}</Button>}
    </div>
    {open && <FolderPicker initial={value} close={() => show(false)} pick={path => { set(path); show(false); }} />}
  </>;
}

export function FolderPicker({ initial, close, pick, method = 'onboarding.folders' }: {
  initial: string; close: () => void; pick: (path: string) => void; method?: 'onboarding.folders' | 'project.folders';
}) {
  const t = useWelcomeText();
  const client = useTransport();
  const [path, setPath] = useState(initial);
  const [filter, setFilter] = useState('');
  const [offset, move] = useState(0);
  const [searchable, showSearch] = useState(false);
  const [page, setPage] = useState<FolderList | null | undefined>(undefined);
  function enter(next: string) {
    showSearch(false);
    setPage(undefined);
    setFilter('');
    move(0);
    setPath(next);
  }
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      if (!isHost(client)) return;
      void client.call(method, {
        ...(path ? { path } : {}), ...(filter.trim() ? { search: filter.trim() } : {}), offset,
      }).then(data => {
        if (!current) return;
        setPage(data);
        // 输入或清空关键词时保持搜索框和键盘焦点，直到进入另一个目录。
        if (!offset && !filter) showSearch(data.more || data.folders.length > 6);
      }).catch(() => { if (current) setPage(null); });
    }, filter ? 180 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [path, filter, offset, client, method]);

  const address = page?.path ?? path;
  const currentName = address.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || address || t.home;
  return <Dialog open title={t.pick} className="m-folder-picker" onClose={close} footer={<>
    <Button onClick={close}>{t.cancel}</Button>
    <Button data-pick-folder variant="primary" disabled={!page} onClick={() => page && pick(page.path)}>{t.choose}</Button>
  </>}>
    <div className="m-welcome__actions">
      <Button size="sm" disabled={!path && !offset && !filter} onClick={() => enter('')}>{t.home}</Button>
      <Button size="sm" disabled={!page?.parent} onClick={() => page?.parent && enter(page.parent)}>↑ {t.parent}</Button>
    </div>
    <details className="m-folder-picker__path">
      <summary title={t.showFolderPath}>
        <span>{t.currentFolder}</span><bdi>{currentName}</bdi>
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 20 20" fill="none">
          <path d="m4 7 6 6 6-6" stroke="currentColor" strokeWidth="1.7" />
        </svg>
      </summary>
      <code dir="auto">{address}</code>
    </details>
    {searchable && <Input placeholder={t.search}
      aria-label={t.search} value={filter} maxLength={128} autoComplete="off"
      onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
      onChange={event => { setPage(undefined); setFilter(event.target.value); move(0); }} />}
    <div className="m-folder-picker__list" role="group" aria-label={t.folders} aria-busy={page === undefined}>
      {page === null ? <p role="alert">{t.readError}</p> : !page ? <Spinner /> :
        page.folders.length ? page.folders.map(name =>
          <Button variant="ghost" key={name} onClick={() => enter(joinFolder(page.path, name))}>
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7ZM3 10h18" />
            </svg><bdi>{name}</bdi><span aria-hidden="true">›</span>
          </Button>) : <p>{filter.trim() || offset ? t.noFolders : t.emptyFolder}</p>}
    </div>
    {(offset > 0 || page?.more) && <div className="m-welcome__actions">
      <Button size="sm" disabled={!offset} onClick={() => { setPage(undefined); move(Math.max(0, offset - 80)); }}>{t.previous}</Button>
      <Button size="sm" disabled={!page?.more} onClick={() => { setPage(undefined); move(offset + 80); }}>{t.next}</Button>
    </div>}
  </Dialog>;
}
