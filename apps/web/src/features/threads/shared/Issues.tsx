import { useState } from 'react';
import { Button, Dialog, Input } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { LinkedIssue } from '../../../lib/transport.ts';
import { useLazyComponent } from '../../../lib/useLazyComponent.ts';
import { IssueLink } from './IssueLink.tsx';
export { IssueLink };
import { toTransportError } from './hooks.ts';
import './issues.css';

export type PickerProps = { kind: 'recent' | 'remote'; pick: (url: string) => void; disabled: boolean; start?: (url: string) => void };

const load = () => import('./IssuePicker.tsx').then(mod => mod.IssuePicker);
function LazyPicker(props: PickerProps) {
  const { Component, failed, retry } = useLazyComponent(load);
  const en = useLocale() === 'en';
  if (Component) return <Component {...props} />;
  return failed ? <Button type="button" onClick={retry}>{en ? 'Reload issues' : '重新加载工单'}</Button>
    : <span role="status">{en ? 'Loading…' : '正在加载…'}</span>;
}

export function IssueInput({ value, setValue, disabled, start }: { value: string; setValue: (value: string) => void; disabled: boolean; start?: (url: string) => void }) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const [show, setShow] = useState<'recent' | 'remote' | null>(null);
  const pick = (url: string) => { setValue(url); setShow(null); };
  return <div className="m-issues">
    <label className="m-form__field">{en ? 'Issue link (optional)' : '工单链接（可选）'}
      <Input value={value} disabled={disabled} maxLength={2048} onChange={e => setValue(e.target.value)}
        placeholder="https://github.com/owner/repo/issues/123" />
    </label>
    <small>{en ? 'GitHub, GitLab, Jira, Linear or GitHub owner/repo#123. Links are not run as commands.'
      : '支持 GitHub、GitLab、Jira、Linear 链接或 GitHub 的 owner/repo#编号。链接不会作为命令执行。'}</small>
    <div className="m-issues__actions">
      <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => setShow(show === 'recent' ? null : 'recent')}>
        {show === 'recent' ? (en ? 'Hide recent issues' : '收起工单') : (en ? 'Browse recent linked issues' : '浏览最近关联的工单')}
      </Button>
      {!transport.session && transport.supports('issue.search') && <Button type="button" size="sm" disabled={disabled}
        onClick={() => setShow(show === 'remote' ? null : 'remote')}>
        {show === 'remote' ? (en ? 'Close search' : '收起搜索') : (en ? 'Search remote issues' : '搜索远端工单')}
      </Button>}
    </div>
    {show && <LazyPicker kind={show} start={start} disabled={disabled} pick={pick} />}
  </div>;
}

export function ThreadIssues({ threadId, issues, archived, reload }: {
  threadId: string; issues: LinkedIssue[]; archived: boolean; reload: () => void;
}) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const update = async (action: 'add' | 'remove', issue: string) => {
    if (busy || archived) return;
    setBusy(true);
    setError('');
    try {
      await transport.call('thread.issue', { threadId, action, issue });
      if (action === 'add') setValue('');
      reload();
    } catch (err) { setError(toTransportError(err).message); }
    finally { setBusy(false); }
  };
  const close = () => { if (!busy) { setOpen(false); setError(''); setValue(''); } };
  return <>
    <Button size="sm" onClick={() => { reload(); setOpen(true); }}>
      {issues.length ? (en ? 'Issues' : '工单') + ' · ' + issues.length
        : archived ? (en ? 'Linked issues' : '关联的工单') : (en ? 'Link issue' : '关联工单')}
    </Button>
    <Dialog open={open} title={en ? 'Linked issues' : '关联工单'} onClose={close}
      footer={<Button disabled={busy} onClick={close}>{en ? 'Done' : '完成'}</Button>}>
      <div className="m-issues">
        {issues.map(item => <div className="m-issues__row" key={item.url}>
          <div><IssueLink issue={item} /><small>{item.url}</small></div>
          {!archived && <Button size="sm" disabled={busy} onClick={() => void update('remove', item.url)}>{en ? 'Unlink' : '解除关联'}</Button>}
        </div>)}
        {!issues.length && <small>{en ? 'No linked issues.' : '还没有关联工单。'}</small>}
        {!archived && <>
          <IssueInput value={value} setValue={setValue} disabled={busy} />
          <Button variant="primary" disabled={busy || !value.trim()} onClick={() => void update('add', value.trim())}>
            {en ? 'Link issue' : '关联工单'}
          </Button>
        </>}
        {error && <p role="alert">{error}</p>}
      </div>
    </Dialog>
  </>;
}
