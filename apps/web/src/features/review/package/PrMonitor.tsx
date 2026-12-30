import { useEffect, useRef, useState } from 'react';
import { Badge, Button } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { PrWatchStatus, PullRequest } from '../../../lib/transport.ts';
import { toTransportError } from '../../threads/shared/hooks.ts';

export function PrMonitor({ threadId, pr, reload, disabled }: {
  threadId: string; pr: PullRequest; reload: () => void; disabled: boolean;
}) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const [status, set] = useState<PrWatchStatus>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');
  const [wakes, setWakes] = useState(6);
  const [failures, setFailures] = useState(8);
  const version = useRef(0);
  const url = pr.url;
  const snapshotId = pr.snapshot?.id;
  useEffect(() => {
    const seq = ++version.current;
    if (busy) return;
    let first = true;
    async function poll() {
      try {
        const s = await transport.call('git.prWatch', { threadId, url, action: 'status' });
        if (seq !== version.current) return;
        if (first) { setWakes(s.maxWakes); setFailures(s.maxFailures); first = false; }
        set(s);
      } catch (e) { if (seq === version.current) fail(toTransportError(e).message); }
    }
    void poll();
    const timer = setInterval(() => { if (!document.hidden) void poll(); }, 15000);
    return () => { ++version.current; clearInterval(timer); };
  }, [threadId, url, transport, busy]);

  async function change(action: 'stop' | 'start') {
    if (busy || !snapshotId) return;
    wait(true);
    fail('');
    try {
      const result = await transport.call('git.prWatch', action === 'stop'
        ? { threadId, url, action } : { threadId, url, action, snapshotId, maxWakes: wakes, maxFailures: failures });
      set(result);
    } catch (e) { fail(toTransportError(e).message); }
    finally { wait(false); }
  }
  const reason = status?.reason && ({
    read: en ? 'Repeated read failures' : '连续读取失败',
    limit: en ? 'Hourly limit reached' : '唤醒次数达到上限',
    mode: en ? 'Supervised mode required' : '请切回监督模式',
    send: en ? 'Delivery failed' : '消息未送达',
  })[status.reason];
  const stale = status && status.snapshotId !== snapshotId;
  const active = status?.state === 'watching';
  const valid = [wakes, failures].every(v => Number.isInteger(v) && v >= 1 && v <= 60);
  return <div>
    {error && <div role="alert" className="m-review__notice">{error}</div>}
    {status && <div className="m-review__bar">
      {status.state !== 'off' && <>
        <Badge tone={active ? 'success' : 'danger'}>{active ? (en ? 'Watching PR' : '监视中') : (en ? 'Paused' : '已暂停')}</Badge>
        <small>{reason} {en ? 'Wakes this hour' : '近一小时唤醒'} {status.wakes}/{status.maxWakes} · {en ? 'Read failures' : '连续读取失败'} {status.failures}/{status.maxFailures}</small>
        {status.lastPoll && <small>{en ? 'Last poll' : '上次轮询'} {new Date(status.lastPoll).toLocaleTimeString()}</small>}
        {status.pending && <small>{en ? 'Pending changes' : '有变化待处理'}</small>}
        <Button size="sm" disabled={busy} onClick={() => void change('stop')}>{en ? 'Stop watching' : '停止监视'}</Button>
      </>}
      {stale && <Button size="sm" disabled={disabled} onClick={reload}>{en ? 'Load updated PR' : '查看最新 PR'}</Button>}
      {!active && !stale && <details>
        <summary>{status.state === 'off' ? (en ? 'Watch PR' : '自动监视 PR') : (en ? 'Reset watch' : '重置监视')}</summary>
        <p>{en ? 'Checks every minute in supervised mode. Automatic messages may incur model costs. Sends a summary when checks fail, required checks pass, a review arrives, conflicts appear or the PR joins a merge queue. Comments alone do not wake the agent. Reset uses this snapshot as a new baseline and clears limits.' :
          '监督模式下每分钟检查一次，自动唤醒可能产生模型费用。检查失败、必需检查通过、新评审、出现冲突或进入合并队列时，自动发送摘要。普通评论不会唤醒智能体。重置会以当前快照为起点并清零计数。'}</p>
        <div className="m-review__bar">
          <label>{en ? 'Wakes per hour' : '每小时最多唤醒'} <input type="number" min="1" max="60" value={wakes || ''} onChange={e => setWakes(Number(e.target.value))} /></label>
          <label>{en ? 'Pause after failed reads' : '连续读取失败几次后暂停'} <input type="number" min="1" max="60" value={failures || ''} onChange={e => setFailures(Number(e.target.value))} /></label>
          <Button size="sm" variant="primary" disabled={!valid || busy || disabled} onClick={() => void change('start')}>{en ? 'Start watching' : '开启监视'}</Button>
        </div>
      </details>}
    </div>}
  </div>;
}
