import { useEffect, useRef, useState } from 'react';
import { Badge, Button } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import type { AutoMergeReason, AutoMergeStatus } from '../../../lib/transport.ts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { toTransportError } from '../../threads/shared/hooks.ts';

const reasons: Record<AutoMergeReason, [string, string]> = {
  cancelled: ['已取消', 'Cancelled'],
  expired: ['等待时间已到', 'Time limit reached'],
  changed: ['PR、提交、目标分支或压缩说明已变化', 'PR, commit, target or squash message changed'],
  workspace: ['请核对线程、工作区和验证证据', 'Check the thread, workspace and verification evidence'],
  checks: ['平台检查失败', 'Platform checks failed'],
  blocked: ['请核对冲突、评审、草稿或平台合并队列', 'Check conflicts, reviews, draft status or the merge queue'],
  read: ['连续三次无法核对平台状态', 'Could not verify platform status three times'],
  rejected: ['平台已拒绝合并，请重新同步', 'Merge rejected. Refresh the PR.'],
  uncertain: ['合并结果未知，请先到平台确认，系统不会重试', 'Outcome unknown. Check the platform. No retry will be sent.'],
  shutdown: ['服务已关闭', 'Service stopped'],
};

export function useAutoMerge(threadId: string, url: string, supported: boolean, reload: () => void) {
  const transport = useTransport();
  const [status, set] = useState<AutoMergeStatus>({ state: 'off' });
  const [error, fail] = useState('');
  const [cancelling, wait] = useState(false);
  const seq = useRef(0);
  const refresh = useRef(reload);
  refresh.current = reload;
  const update = (next: AutoMergeStatus) => {
    seq.current++;
    set(next);
    fail('');
  };
  useEffect(() => {
    if (!supported) return;
    async function poll() {
      const id = ++seq.current;
      try {
        const next = await transport.call('git.autoMerge', { action: 'status', threadId });
        if (seq.current !== id) return;
        if (next.state === 'merged' && next.url === url) refresh.current();
        update(next);
      } catch (e) { if (id === seq.current) fail(toTransportError(e).message); }
    }
    const visible = () => { if (!document.hidden) void poll(); };
    void poll();
    const timer = setInterval(visible, 15000);
    document.addEventListener('visibilitychange', visible);
    return () => { seq.current++; clearInterval(timer); document.removeEventListener('visibilitychange', visible); };
  }, [supported, threadId, transport, url]);
  async function cancel() {
    if (cancelling || status.state !== 'waiting') return;
    wait(true);
    try { update(await transport.call('git.autoMerge', { action: 'cancel', threadId, jobId: status.jobId })); }
    catch (err) { fail(toTransportError(err).message); }
    finally { wait(false); }
  }
  return { status, update, cancel, cancelling, error, active: status.state === 'waiting' || status.state === 'submitting' };
}

export function AutoMergeNotice({ job, url }: { job: ReturnType<typeof useAutoMerge>; url: string }) {
  const en = useLocale() === 'en';
  const s = job.status;
  return <>
    {job.error && <div className="m-review__notice" role="alert">{job.error}</div>}
    {s.state === 'stopped' && s.url === url && s.reason && <small role="status">
      {en ? 'Auto-merge stopped · ' : '自动合并已停止 · '}{reasons[s.reason][en ? 1 : 0]}
    </small>}
    {(s.state === 'waiting' || s.state === 'submitting') && <div className="m-pr__draft" role="status">
      <div className="m-review__bar">
        <Badge tone="accent">{s.state === 'waiting' ? (en ? 'Awaiting merge checks' : '自动合并等待中') : (en ? 'Submitting merge' : '正在提交合并')}</Badge>
        <code>{s.head.slice(0, 10)} → <bdi>{s.base}</bdi></code>
        {s.squash && <Badge tone="neutral">{en ? 'Squash' : '压缩合并'}</Badge>}
        {s.state === 'waiting' && <Button size="sm" disabled={job.cancelling} onClick={() => void job.cancel()}>
          {en ? 'Cancel auto-merge' : '取消自动合并'}
        </Button>}
      </div>
      {s.url !== url && <code>{s.url}</code>}
      {s.waitingOn && <small>{s.waitingOn === 'checks' ? (en ? 'Waiting for CI checks' : '等待平台检查通过')
        : (en ? 'Waiting for reviews or platform rules' : '等待评审或平台合并条件满足')}</small>}
      <small>{en ? 'Expires ' : '有效期至 '}{new Date(s.expiresAt).toLocaleString(en ? 'en' : 'zh-CN')}
        {s.lastPoll && <> · {en ? 'Last check ' : '上次检查 '}{new Date(s.lastPoll).toLocaleTimeString()}</>}
        {s.failures > 0 && <> · {en ? 'Read failures ' : '读取失败 '}{s.failures}/3</>}
      </small>
    </div>}
  </>;
}
