import { useRef, useState } from 'react';
import type { ThreadSummary, ThreadWait } from '@marina/contracts';
import { Button, Dialog, Sheet } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { newClientId } from '../shared/format.ts';
import { useThreadDirectory } from '../shared/useThreadDirectory.ts';
import { toTransportError, useIsNarrow } from '../shared/hooks.ts';

interface Props {
  thread: ThreadSummary;
  expectedLastSeq: number;
  close: () => void;
  reload: () => void;
}

function available(thread: ThreadSummary, id: string) {
  if (thread.waitingFor?.reason !== 'pr-open' && /^(exited|killed):/.test(thread.statusReason ?? '')) return false;
  if (thread.isArchived || thread.id === id || thread.provider.capabilities.output === 'terminal' ||
    thread.status === 'failed' || ['background:incomplete', 'turn:interrupted', 'turn:error', 'recovered',
      'provider:cancelled'].includes(thread.statusReason ?? '')) return false;
  return !!thread.waitingFor || !(thread.statusReason === 'turn:completed' || thread.statusReason?.startsWith('verify:'));
}

export default function WaitSheet({ thread, expectedLastSeq, close, reload }: Props) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const narrow = useIsNarrow();
  const [kind, setKind] = useState<'thread' | 'timer'>('timer');
  const [minutes, setMinutes] = useState(15);
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<(ThreadWait & { commandId: string }) | null>(null);
  const others = useThreadDirectory(kind === 'thread');
  const options = others.data?.threads.filter(item => available(item, thread.id)) ?? [];
  const stale = expectedLastSeq !== thread.lastSeq;
  const selected = options.find(item => item.id === target);
  const ready = !stale && (kind === 'timer' || !!selected);
  const reset = () => { setError(''); request.current = null; };

  async function apply() {
    if (busy || !ready) return;
    setBusy(true);
    setError('');
    try {
      if (!request.current) {
        const source: ThreadWait['source'] = kind === 'timer'
          ? { kind, dueAt: (await transport.call('env.describe', {})).now + minutes * 60000 }
          : { kind, threadId: target };
        request.current = { threadId: thread.id, source, expectedLastSeq, commandId: newClientId() };
      }
      await transport.call('thread.wait', request.current);
      close();
    } catch (issue) {
      const problem = toTransportError(issue);
      setError(problem.code === 'offline'
        ? (en ? 'Connection lost. Check the thread after reconnecting.' : '连接中断，重连后请先查看线程状态。')
        : problem.message);
    } finally {
      reload();
      setBusy(false);
    }
  }

  const Panel = narrow ? Sheet : Dialog;
  return <Panel open className="m-wait-panel" {...(narrow ? { side: 'bottom' as const } : {})} title={en ? 'Set a wait' : '设置等待'}
    onClose={() => { if (!busy) close(); }}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={close}>{en ? 'Cancel' : '取消'}</Button>
      <Button variant="primary" loading={busy} disabled={busy || !ready} data-wait-submit="" onClick={() => void apply()}>
        {en ? 'Start waiting' : '开始等待'}
      </Button>
    </>}>
    <div className="m-wait-form">
      <label className="m-form__field">{en ? 'Remind me' : '提醒条件'}
        <select className="m-select" value={kind} data-wait-kind="" disabled={busy}
          onChange={e => { reset(); setKind(e.target.value === 'thread' ? 'thread' : 'timer'); }}>
          <option value="timer">{en ? 'After a delay' : '一段时间后'}</option>
          <option value="thread">{en ? 'When another thread finishes' : '另一条线程完成时'}</option>
        </select>
      </label>
      {kind === 'timer' ? <label className="m-form__field">{en ? 'Wait for' : '等待时长'}
        <select className="m-select" data-wait-minutes="" value={minutes} disabled={busy}
          onChange={e => { reset(); setMinutes(Number(e.target.value)); }}>
          {[5, 15, 30, 60, 120, 240, 1440].map(n => <option key={n} value={n}>{n < 60
            ? n + (en ? ' minutes' : ' 分钟') : (n / 60) + (en ? n === 60 ? ' hour' : ' hours' : ' 小时')}</option>)}
        </select>
      </label> : <>
        <label className="m-form__field">{en ? 'Thread on this host' : '当前主机上的线程'}
          <select className="m-select" data-wait-thread="" value={target} disabled={busy || others.loading}
            onChange={e => { reset(); setTarget(e.target.value); }}>
            <option value="" disabled>{en ? 'Choose a thread' : '选择要等待的线程'}</option>
            {options.map(item => <option key={item.id} value={item.id}>
              {item.id.slice(-6)} · {item.title} · {item.projectTitle ?? (en ? 'Temporary' : '临时线程')}
            </option>)}
          </select>
        </label>
        {selected && <div className="m-wait-target" role="status" data-wait-target="">
          <span>{selected.projectTitle ?? (en ? 'Temporary thread' : '临时线程')} · {selected.provider.label} · {selected.id.slice(-6)}</span>
          <strong>{selected.title}</strong>
        </div>}
        {others.error ? <Button onClick={others.reload}>{en ? 'Reload threads' : '重新读取线程'}</Button>
          : !others.loading && options.length === 0 && <p role="status">{en ? 'No other active threads on this host.' : '这台主机上没有其他可等待的线程。'}</p>}
        <p className="m-form__hint">{en ? 'Open pull requests and running background tasks hold up completion.'
          : '主回合结束后，仍需等关联 PR 关闭、后台任务结束。'}</p>
      </>}
      <p className="m-form__hint">{en ? 'A reminder will appear in the inbox. No message will be sent to the agent. You can end the wait early.'
        : '满足条件后，收件箱会出现一条提醒。不会自动向智能体发送消息。你可以随时结束等待。'}</p>
      {stale ? <p role="alert">{en ? 'The thread changed. Reopen this panel to review it.' : '线程已有变化，请关闭后重新核对。'}</p>
        : error && <p role="alert">{error}</p>}
    </div>
  </Panel>;
}
