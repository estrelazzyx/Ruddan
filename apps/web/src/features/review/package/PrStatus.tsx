import { PrCollaboration } from './PrCollaboration.tsx';
import { AutoMergeNotice, useAutoMerge } from './AutoMerge.tsx';
import { PrMonitor } from './PrMonitor.tsx';
import { useEffect, useState } from 'react';
import { Badge, Button, Dialog, useToast, type Tone } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { PullRequest, RepairSelection, RpcResult } from '../../../lib/transport.ts';
import { newClientId } from '../../threads/shared/format.ts';
import { toTransportError } from '../../threads/shared/hooks.ts';

const labels = {
  none: ['没有检查', 'No checks', 'neutral'], pending: ['检查中', 'Pending', 'accent'],
  failed: ['检查失败', 'Failed', 'danger'], passed: ['检查通过', 'Passed', 'success'],
  unknown: ['检查待确认', 'Unknown', 'neutral'], skipped: ['已跳过', 'Skipped', 'neutral'],
} as const;

function Check({ status, en }: { status: keyof typeof labels; en: boolean }) {
  const [cn, english, tone] = labels[status];
  return <Badge tone={tone as Tone}>{en ? english : cn}</Badge>;
}

export function PrStatus({ pr, threadId, head, verified, reload, disabled, local, agent, delegated, preselectSquash }: {
  preselectSquash: boolean; delegated: boolean;
  pr: PullRequest; threadId: string; head: string | null; verified: boolean; reload: () => void; disabled: boolean; local: boolean; agent: boolean;
}) {
  const en = useLocale() === 'en';
  const { toast } = useToast();
  const transport = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [comments, setComments] = useState<number[]>([]);
  const [checks, setChecks] = useState<number[]>([]);
  const [preview, setPreview] = useState<{ text: string; selection: RepairSelection; key: string } | null>(null);
  const state = en ? pr.state : ({ open: '开放中', closed: '已关闭', merged: '已合并' })[pr.state];
  const snap = pr.snapshot;
  const canMerge = !!snap && local && pr.state === 'open' && transport.supports('git.mergePr') && /^https:\/\/(github|gitlab)\.com\//.test(pr.url);
  const canAuto = canMerge && transport.supports('git.autoMerge');
  const job = useAutoMerge(threadId, pr.url, canAuto, reload);
  const [automatic, setAutomatic] = useState(false);
  const [hours, setHours] = useState<1 | 4 | 12 | 24>(4);
  const auto = canAuto && automatic;
  const mergeProblem = !snap?.baseBranch || !snap.head ? (en ? 'Sync the PR to check the target branch.' : '请同步 PR 以核对目标分支。')
    : head !== snap.head ? (en ? 'Check out the PR head first.' : '请先切换到 PR 对应提交。')
    : snap.inMergeQueue || snap.incomplete.includes('checks') ||
      (auto ? pr.hasConflicts === true || snap.mergeGate === 'blocked' || !['passed', 'none', 'pending'].includes(pr.checks)
        : pr.hasConflicts !== false || snap.requiredPassed === false || !['passed', 'none'].includes(pr.checks))
      ? (en ? 'Check the queue, conflicts and CI status.' : '请核对队列、冲突和平台检查状态。')
    : !verified ? (en ? 'Verify the clean working tree first.' : '请在干净的工作区完成验证。') : '';
  const [strip, setStrip] = useState(() => canMerge && preselectSquash && transport.supports('git.previewSquash'));
  const [squash, setSquash] = useState<(RpcResult<'git.previewSquash'> & { until: number }) | null>(null);
  useEffect(() => {
    if (!squash || busy) return;
    const timer = setTimeout(() => {
      setSquash(null);
      setError(en ? 'Preview expired. Preview again before merging.' : '预览已过期，请重新预览压缩提交说明。');
    }, Math.max(0, squash.until - Date.now()));
    return () => clearTimeout(timer);
  }, [squash, busy, en]);
  const previewSquash = async () => {
    if (!snap || !head || busy || disabled || mergeProblem) return;
    setBusy(true);
    setError('');
    setSquash(null);
    try {
      const result = await transport.call('git.previewSquash', { threadId, snapshotId: snap.id, expectedHead: head });
      setSquash({ ...result, until: Date.now() + 120000 });
    } catch (err) { setError(toTransportError(err).message); }
    finally { setBusy(false); }
  };
  const merge = async () => {
    if (strip && !squash) return;
    if (!snap || !head || busy || disabled || mergeProblem) return;
    setError('');
    setBusy(true);
    try {
      const params = { threadId, snapshotId: snap.id, expectedHead: head,
        ...(strip && squash ? { squashTicket: squash.ticket } : {}) };
      if (auto) {
        job.update(await transport.call('git.autoMerge', { ...params, action: 'start', hours }));
        setAutomatic(false);
        setStrip(false);
      } else {
        await transport.call('git.mergePr', params);
        toast({ title: en ? 'PR merged' : 'PR 已合并', tone: 'success' });
      }
    } catch (err) { setError(toTransportError(err).message); }
    finally { setSquash(null); setBusy(false); reload(); }
  };
  const canSend = local && agent && transport.supports('git.sendRepair');
  const act = async (action: 'refresh' | 'preview' | 'send') => {
    if (disabled || busy) return;
    setBusy(true);
    setError('');
    try {
      if (action === 'refresh') {
        await transport.call('git.refreshPr', { threadId, url: pr.url });
        reload();
      } else if (action === 'preview' && snap) {
        const selection: RepairSelection = { threadId, snapshotId: snap.id, comments, checks, locale: en ? 'en' : 'zh' };
        const { text } = await transport.call('git.previewRepair', selection);
        setPreview({ text, selection, key: newClientId() });
      } else if (action === 'send' && preview) {
        const result = await transport.call('git.sendRepair', { ...preview.selection, clientMessageId: preview.key });
        setPreview(null);
        setChecks([]);
        setComments([]);
        toast({ title: result.warning || (en ? 'Sent to thread' : '已回传到当前线程'), tone: 'success' });
      }
    } catch (err) { setError(toTransportError(err).message); }
    finally { setBusy(false); }
  };
  const toggle = (indices: number[], i: number) => indices.includes(i) ? indices.filter(x => x !== i) : [...indices, i];
  return <section className="m-pr">
    <div className="m-review__bar">
      <a href={pr.url} target="_blank" rel="noopener noreferrer">PR #{pr.id} · {pr.title} ↗</a>
      <Badge tone="neutral">{snap ? state : (en ? 'Open at creation' : '创建时已开放')}</Badge>
      {local && transport.supports('git.refreshPr') && <Button size="sm" disabled={busy || disabled} onClick={() => void act('refresh')}>
        {busy ? (en ? 'Working…' : '处理中…') : (en ? 'Refresh PR' : '同步 PR')}
      </Button>}
      {local && snap?.head && snap.baseBranch && pr.state === 'open' && transport.supports('git.prRead') &&
        <PrCollaboration pr={pr} threadId={threadId} agent={agent} disabled={disabled || busy || job.active} reload={reload} />}
    </div>
    {error && !preview && <div className="m-review__notice" role="alert">{error}</div>}
    {!snap && <small>{en ? 'Checks, comments and conflicts have not been fetched.' : '尚未同步检查、评论和冲突状态。'}</small>}
    {snap && pr.state === 'open' && local && (agent || delegated) && transport.supports('git.prWatch') &&
      <PrMonitor threadId={threadId} pr={pr} delegated={delegated} disabled={disabled} reload={reload} />}
    {snap && <>
      <div className="m-review__bar">
        <Check status={pr.checks} en={en} />
        {pr.state === 'open' && <Badge tone={pr.hasConflicts ? 'danger' : 'neutral'}>
          {pr.hasConflicts == null ? (en ? 'Conflict status unknown' : '冲突待确认') :
            pr.hasConflicts ? (en ? 'Conflicts' : '存在冲突') : (en ? 'No conflicts' : '无冲突')}
        </Badge>}
        <code>{snap.head?.slice(0, 10)}</code>
        <small>{en ? 'Last sync' : '上次同步'} {new Date(snap.at).toLocaleString(en ? 'en' : 'zh-CN')}</small>
      </div>
      {canAuto && <AutoMergeNotice job={job} url={pr.url} />}
      {canMerge && !job.active &&
        <div className="m-pr__merge">
          {canAuto && <>
            <label><input type="checkbox" checked={automatic} disabled={busy || disabled}
              onChange={e => { setAutomatic(e.target.checked); setError(''); }} />
              {en ? 'Merge automatically when checks pass' : '检查通过后自动合并'}
            </label>
            {auto && <div className="m-pr__draft">
              <label>{en ? 'Wait up to' : '最长等待'}
                <select value={hours} onChange={e => setHours(Number(e.target.value) as typeof hours)} disabled={busy || disabled}>
                  {[1, 4, 12, 24].map(n => <option key={n} value={n}>{n}{en ? n === 1 ? ' hour' : ' hours' : ' 小时'}</option>)}
                </select>
              </label>
              <small>{en ? 'After system confirmation, Ruddan checks every minute and can merge this commit once without another prompt. It stops on failure, branch changes or service restart.'
                : '系统确认后，Ruddan 每分钟检查一次，满足条件时直接合并本次提交，不再弹窗。检查失败、分支变更或服务重启会停止任务。'}</small>
            </div>}
          </>}
          {transport.supports('git.previewSquash') && <>
            <label><input data-pr-squash="" type="checkbox" checked={strip} disabled={busy || disabled}
              onChange={event => { setStrip(event.target.checked); setSquash(null); setError(''); }} />
              {en ? 'Squash this PR and remove known agent co-author trailers' : '本次压缩合并并移除已识别的智能体共同署名'}
            </label>
            {strip && <>
              <small>{en ? 'This combines the commits into one. Preview reads commit messages from the platform. Check the final text and omitted credits.'
                : '这会把分支提交压缩成一条。预览会读取平台上的提交说明，请核对最终文本和移除名单。'}</small>
              <Button size="sm" disabled={busy || disabled || !!mergeProblem} onClick={() => void previewSquash()}>
                {en ? 'Preview squash message' : '预览压缩提交说明'}
              </Button>
              {squash && <div className="m-pr__draft">
                <strong>{en ? 'Preview' : '预览编号'} · {squash.previewId} · {squash.commits} {en ? 'commits' : '个提交'}</strong>
                <pre dir="auto">{squash.text}</pre>
                <strong>{en ? 'Trailers to remove' : '将移除的尾注'} · {squash.removed.length}</strong>
                {squash.removed.length > 0 && <pre dir="auto">{squash.removed.join('\n')}</pre>}
                <small>{en ? 'Matched identities' : '识别规则'} · {squash.identities.join(', ')}</small>
                <small>{en ? 'Match this ID in the system dialog. Preview valid for two minutes.' : '请与系统窗口中的预览编号核对。预览有效期两分钟。'}</small>
              </div>}
            </>}
          </>}
          <div className="m-review__bar">
          {snap.baseBranch && <code>→ <bdi>{snap.baseBranch}</bdi></code>}
          <Button size="sm" disabled={busy || disabled || !!mergeProblem || (strip && !squash)} onClick={() => void merge()}>
            {auto ? (en ? 'Confirm auto-merge locally' : '在本机确认自动合并') : (en ? 'Review merge on this computer' : '在本机核对合并')}
          </Button>
          <small>{mergeProblem || (en ? 'Requires system confirmation. The server rechecks evidence and the PR head.'
            : '需要系统窗口确认。服务端会复查验证证据和 PR 分支头。')}</small>
          </div>
        </div>}
      {snap.head && head !== snap.head && <small>{en ? 'Local HEAD differs from the PR snapshot.' : '本地提交与上次同步的 PR 提交不同。'}</small>}
      {snap.incomplete.length > 0 && <div className="m-review__notice">
        {en ? 'Partial data. Check the PR for all ' + snap.incomplete.join(' and ') : snap.incomplete.map(k => k === 'checks' ? '检查' : '评论').join('和') + '数据不完整，请到平台核对。'}
      </div>}
      <details>
        <summary>{en ? 'Checks' : '检查'} ({snap.checks.length}) · {en ? 'Comments' : '评论'} ({snap.comments.length})</summary>
        <small>{en ? 'External content. Review before forwarding.' : '以下为平台外部内容，请核对后再回传。'}</small>
        {snap.checks.map((c,i) => <div key={i}>
          <label>{canSend && c.status === 'failed' && <input type="checkbox" checked={checks.includes(i)} onChange={() => setChecks(toggle(checks, i))} />}
            <Check status={c.status} en={en} /> <bdi>{c.name}</bdi></label>
          {c.summary && <pre>{c.summary}</pre>}
        </div>)}
        {snap.comments.map((c,i) => <div key={i}>
          <label>{canSend && <input type="checkbox" checked={comments.includes(i)} onChange={() => setComments(toggle(comments, i))} />}
            <strong><bdi>{c.author}</bdi></strong> <code>{c.location}</code></label>
          <pre>{c.body}</pre>
        </div>)}
      </details>
      {canSend && !!(comments.length + checks.length) && <Button size="sm" disabled={busy || disabled} onClick={() => void act('preview')}>
        {en ? 'Preview feedback' : '预览回传'} ({comments.length + checks.length})
      </Button>}
    </>}
    <Dialog open={!!preview} title={en ? 'Review feedback' : '核对回传内容'} onClose={() => { if (!busy) setPreview(null); }}
      footer={<><Button disabled={busy} onClick={() => setPreview(null)}>{en ? 'Cancel' : '取消'}</Button>
        <Button variant="primary" disabled={disabled || busy} onClick={() => void act('send')}>{en ? 'Send to thread' : '发送到线程'}</Button></>}>
      {error && <div role="alert">{error}</div>}
      <pre className="m-pr-preview">{preview?.text}</pre>
    </Dialog>
  </section>;
}
