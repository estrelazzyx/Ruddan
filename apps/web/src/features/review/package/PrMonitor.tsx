import { useEffect, useRef, useState } from 'react';
import { Badge, Button } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link } from '../../../lib/router.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { PrWatchStatus, PullRequest } from '../../../lib/transport.ts';
import { toTransportError } from '../../threads/shared/hooks.ts';

export function PrMonitor({ threadId, pr, reload, disabled, delegated }: {
  threadId: string; delegated: boolean; pr: PullRequest; reload: () => void; disabled: boolean;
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

  const parent = status?.wakeParent;
  const blocked = parent ? !parent.available : delegated;
  async function change(action: 'stop' | 'start') {
    if (busy || !snapshotId || (action === 'start' && blocked)) return;
    wait(true);
    fail('');
    try {
      const result = await transport.call('git.prWatch', action === 'stop'
        ? { threadId, url, action } : { threadId, url, action, snapshotId, maxWakes: wakes, maxFailures: failures,
          ...(parent && { wakeThreadId: parent.threadId }) });
      set(result);
    } catch (e) { fail(toTransportError(e).message); }
    finally { wait(false); }
  }
  const reason = status?.reason && ({
    read: en ? 'Repeated read failures' : '连续读取失败',
    limit: en ? 'Hourly limit reached' : '唤醒次数达到上限',
    parent: en ? 'Confirm the parent chat to resume' : '请重新确认接收通知的主对话',
    mode: en ? 'Supervised mode required' : '请切回监督模式',
    send: en ? 'Delivery failed. Check the chat before resetting.' : '提醒未送达，请检查对话后再重置。',
    unconfirmed: en ? 'Delivery unknown. Check the chat before resetting. No retry was sent.'
      : '提醒是否送达尚未确认，未自动重发。请先核对对话。',
  })[status.reason];
  const deferred = status?.deferred && ({
    approval: en ? 'Waiting for your response' : '等待你处理待办',
    plan: en ? 'Waiting for your plan decision' : '等待你确认或修改计划',
    busy: en ? 'Waiting for the chat or its tasks to finish' : '等待对话或子任务结束',
    failed: en ? 'Check the failed turn first' : '请先核对失败的回合',
    capacity: en ? 'Waiting for a free slot on this account' : '等待账号腾出运行名额',
    rateLimited: en ? 'Waiting for the account rate limit to clear' : '等待账号限流解除',
    unavailable: en ? 'Check the chat and its account' : '请核对对话和账号',
  })[status.deferred];
  const stale = status && status.snapshotId !== snapshotId;
  const active = status?.state === 'watching';
  const valid = [wakes, failures].every(v => Number.isInteger(v) && v >= 1 && v <= 60);
  return <div data-pr-watch={status?.state}>
    {parent && <p className="m-form__hint" data-watch-parent="">
      {en ? 'Only the parent chat can be woken by this PR. ' : '此 PR 的变化只会唤醒主对话。'}
      <Link to={'/threads/' + encodeURIComponent(parent.threadId)}>
        <bdi>{parent.title || (en ? 'Parent chat' : '主对话')}</bdi>
      </Link>
      {blocked && (en ? ' Open it in supervised mode with structured output to enable monitoring.'
        : ' 请确认主对话未归档，使用监督模式并支持结构化输出。')}
    </p>}
    {status && !parent && delegated && <p className="m-form__hint">
      {en ? 'This host could not confirm the parent chat. Monitoring is unavailable here.'
        : '主机无法确认接收通知的主对话，暂时不能开启监视。'}
    </p>}
    {error && <div role="alert" className="m-review__notice">{error}</div>}
    {status && <div className="m-review__bar">
      {status.state !== 'off' && <>
        <Badge tone={active ? 'success' : 'danger'}>{active ? (en ? 'Watching PR' : '监视中') : (en ? 'Paused' : '已暂停')}</Badge>
        {reason && <small data-watch-reason={status.reason}>{reason}</small>}
        <small>{en ? 'Wakes this hour' : '近一小时唤醒'} {status.wakes}/{status.maxWakes} · {en ? 'Read failures' : '连续读取失败'} {status.failures}/{status.maxFailures}</small>
        {status.lastPoll && <small>{en ? 'Last poll' : '上次轮询'} {new Date(status.lastPoll).toLocaleTimeString()}</small>}
        {status.awaitingDelivery && <small data-watch-receipt="">{en ? 'Waiting for agent confirmation' : '等待智能体确认接收'}</small>}
        {status.pending && <small data-watch-deferred={status.deferred}>
          {deferred || (en ? 'Pending changes' : '有变化待处理')}
        </small>}
        <Button size="sm" data-watch-stop="" disabled={busy} onClick={() => void change('stop')}>{en ? 'Stop watching' : '停止监视'}</Button>
      </>}
      {stale && <Button size="sm" disabled={disabled} onClick={reload}>{en ? 'Load updated PR' : '查看最新 PR'}</Button>}
      {!active && !stale && !blocked && <details>
        <summary data-watch-options="">{parent ? (en ? 'Watch from parent chat' : '由主对话监视 PR') : status.state === 'off' ? (en ? 'Watch PR' : '自动监视 PR') : (en ? 'Reset watch' : '重置监视')}</summary>
        <p>{en ? 'Checks every minute in supervised mode. Failed checks, required checks passing, reviews, conflicts or entering the merge queue can wake the agent and incur costs. Comments alone do not.' :
          '监督模式下每分钟检查一次。检查失败、必需检查通过、新评审、冲突或进入合并队列会唤醒智能体，可能产生费用。普通评论不触发。'}
          {status.state === 'paused' && (en ? ' Reset uses the current snapshot and clears the counters.' : '重置会以当前快照为起点并清零计数。')}
        </p>
        <div className="m-review__bar">
          <label>{en ? 'Wakes per hour' : '每小时最多唤醒'} <input type="number" min="1" max="60" value={wakes || ''} onChange={e => setWakes(Number(e.target.value))} /></label>
          <label>{en ? 'Pause after failed reads' : '连续读取失败几次后暂停'} <input type="number" min="1" max="60" value={failures || ''} onChange={e => setFailures(Number(e.target.value))} /></label>
          <Button size="sm" variant="primary" data-watch-start="" disabled={!valid || busy || disabled} onClick={() => void change('start')}>
            {parent ? (en ? 'Confirm parent monitoring' : '确认由主对话监视') : (en ? 'Start watching' : '开启监视')}
          </Button>
        </div>
      </details>}
    </div>}
  </div>;
}
