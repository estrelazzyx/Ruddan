import { useRef, useState } from 'react';
import type { ThreadSummary } from '@marina/contracts';
import { Button, Dialog } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link } from '../../../lib/router.ts';
import { useLazyComponent } from '../../../lib/useLazyComponent.ts';
import { newClientId } from '../shared/format.ts';
import { toTransportError } from '../shared/hooks.ts';

const load = () => import('./WaitSheet.tsx').then(m => m.default);
type Props = { thread: ThreadSummary; reload: () => void };

export function WaitPanel(props: Props & { close: () => void; expectedLastSeq: number }) {
  const { Component, failed, retry } = useLazyComponent(load);
  const en = useLocale() === 'en';
  if (Component) return <Component {...props} />;
  return <Dialog open onClose={props.close} title={en ? 'Set a wait' : '设置等待'}>
    {failed ? <div role="alert">{en ? 'Unable to load the wait options.' : '等待选项加载失败。'}
      <Button onClick={retry}>{en ? 'Retry' : '重试'}</Button>
    </div> : <div role="status">{en ? 'Loading…' : '正在加载…'}</div>}
  </Dialog>;
}

export function WaitInfo({ thread, reload, editable }: Props & { editable: boolean }) {
  const locale = useLocale();
  const en = locale === 'en';
  const transport = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<{ commandId: string; expectedLastSeq: number } | null>(null);
  const wait = thread.waitingFor;
  if (wait?.reason === 'pr-open' && thread.statusReason !== 'background:running') {
    return <span className="m-thread__waiting" data-wait-pr="" role="status">
      {en ? 'Waiting for the pull request to close' : '等待 PR 关闭'}
    </span>;
  }
  if (!wait || thread.status !== 'waiting') return null;
  const timer = wait.wakeSource === 'timer';
  const other = wait.wakeSource === 'thread';
  if (!timer && !other) {
    const label = wait.reason === 'approval' ? (en ? 'Approval needed' : '等待审批')
      : wait.reason === 'question' ? (en ? 'Answer needed' : '等待回答') : wait.reason;
    return <span className="m-thread__waiting" role="status">{label}</span>;
  }
  async function cancel() {
    if (busy || !editable) return;
    setBusy(true);
    setError('');
    if (pending.current?.expectedLastSeq !== thread.lastSeq) {
      pending.current = { commandId: newClientId(), expectedLastSeq: thread.lastSeq };
    }
    try {
      await transport.call('thread.wait', { threadId: thread.id, source: null, ...pending.current });
    } catch (issue) {
      setError(toTransportError(issue).message);
    } finally { reload(); setBusy(false); }
  }
  return <>
    <span className="m-thread__waiting" role="status" data-wait-active={wait.wakeSource}>
      {timer && wait.dueAt ? (en ? 'Remind me at ' : '提醒时间 ') +
        new Date(wait.dueAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })
        : (en ? 'Waiting for another thread' : '等待另一条线程完成')}
    </span>
    {other && wait.targetThreadId && <Link className="m-btn m-btn--sm m-btn--secondary" data-wait-link="" to={'/threads/' + wait.targetThreadId}>
      {en ? 'View thread' : '查看线程'} · {wait.targetThreadId.slice(-6)}
    </Link>}
    {editable && <Button size="sm" data-wait-stop="" disabled={busy} loading={busy} onClick={() => void cancel()}>
      {en ? 'End wait' : '结束等待'}
    </Button>}
    {error && <span role="alert" className="m-thread__waiting">{error}</span>}
  </>;
}
