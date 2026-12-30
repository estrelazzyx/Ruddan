import { useState } from 'react';
import { useToast } from '@marina/ui';
import { Icon } from '../../app/shell/Icon.tsx';
import type { PullRequest } from '../../lib/transport.ts';
import { useGuestIntent, useRemoteSession, useTransport, useTransportStatus } from '../../app/transport.tsx';
import { useLocale } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import { toTransportError, useDebouncedCallback, useTransportCall, useTransportEvents } from '../threads/shared/hooks.ts';
import { reviewPath } from '../offline/reviews.ts';
import './PrSidePanel.css';

const checks = {
  passed: ['检查通过', 'Checks passed', 'success'], pending: ['检查中', 'Checks pending', 'accent'],
  failed: ['检查失败', 'Checks failed', 'danger'], none: ['没有检查', 'No checks', 'neutral'],
  unknown: ['检查待确认', 'Checks unknown', 'neutral'],
} as const;

function webLink(raw: string) {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function PrSidePanel({ threadId }: { threadId: string }) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const session = useRemoteSession();
  const guest = useGuestIntent() || session?.kind === 'guest';
  if (guest || !threadId) return <p className="m-form__hint">{en ? 'PRs are not available here.' : '当前视图不提供 PR。'}</p>;
  return <PullRequestPane key={JSON.stringify(['environmentId' in transport ? transport.environmentId : null, session?.id, threadId])} threadId={threadId} en={en} />;
}

function PullRequestPane({ threadId, en }: { threadId: string; en: boolean }) {
  const transport = useTransport();
  const online = useTransportStatus() === 'online';
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // thread.get 只给汇总。检查明细限手动同步返回的同一份快照，切换关联时不沿用。
  const [details, setDetails] = useState<{ url: string; id: string; checks: Snapshot['checks'] }>();
  // thread.get 只读当前主机里与线程关联的摘要。打开侧栏不查询代码托管平台，不启动 Git。
  const result = useTransportCall('thread.get', { threadId }, [threadId]);
  const refresh = useDebouncedCallback(result.reload, 350);
  useTransportEvents(event => {
    if (event.type === 'thread.changed' && event.threadId === threadId) refresh();
  });
  const { thread, pr } = result.data ?? {};
  const snap = pr?.snapshot;
  const url = pr && webLink(pr.url);
  const writable = transport.kind === 'live' && transport.session === null && !!thread && !thread.isArchived;
  const canReview = online && thread && !(thread.workspace === 'worktree' && !thread.branch) && transport.supports('change.get');
  const canSync = writable && canReview && !!url && transport.supports('git.refreshPr');
  const sync = async () => {
    if (busy || !pr || !canSync) return;
    setError('');
    setBusy(true);
    try {
      const { pr: fresh } = await transport.call('git.refreshPr', { threadId, url: pr.url });
      setDetails(fresh.snapshot && { url: fresh.url, id: fresh.snapshot.id, checks: fresh.snapshot.checks });
    } catch (err) {
      const e = toTransportError(err);
      setError(e.code === 'conflict' ? (en ? 'The linked PR changed. Check it again.' : '关联的 PR 已变化，请重新核对。')
        : en ? 'Could not sync. Showing the last host record.' : '暂时无法同步，以下为主机上次记录。');
    } finally { setBusy(false); result.reload(); }
  };
  const copy = async () => {
    if (!url) return;
    setError('');
    try {
      await navigator.clipboard.writeText(url);
      toast({ title: en ? 'PR link copied' : '已复制 PR 链接', tone: 'success' });
    } catch { setError(en ? 'Could not copy. Use the link in the PR title.' : '无法复制，请使用 PR 标题中的链接。'); }
  };

  const create = writable && transport.supports('git.createPr');
  const compare = !pr && canReview && writable && transport.supports('change.describe');
  const hostLabel = en ? 'Reload from host' : '从主机刷新';
  const syncLabel = busy ? (en ? 'Syncing…' : '同步中…') : (en ? 'Sync PR' : '同步 PR');
  const copyLabel = en ? 'Copy link' : '复制链接';
  const reviewLabel = en ? (pr ? 'Review changes and checks' : 'Review changes') : (pr ? '查看变更与检查' : '查看变更');
  const review = canReview && <Link className="m-pr-side__review" data-pr-review="" aria-label={reviewLabel}
    title={reviewLabel} to={reviewPath(threadId, 'uncommitted', null)}>
    {en ? 'Review' : '查看变更'}<Icon name="right" size={14} /></Link>;

  return <section className="m-pr-side" data-pr-pane="" aria-label={en ? 'Pull request' : '拉取请求'}>
    {!online && <p role="status">{en ? 'Offline. Showing only data already read.' : '已离线，仅显示上次读取的内容。'}</p>}
    {result.loading && online && <p role="status">{en ? 'Reading PR status…' : '正在读取 PR 状态…'}</p>}
    {online && result.error && <p role="alert">{en ? 'Could not load this chat.' : '暂时无法读取当前对话。'}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="m-pr-side__bar">
      {pr ? <div className="m-pr-side__identity">
        <strong title={'PR #' + pr.id}>#{pr.id}</strong>
        <span data-pr-state={pr.state}>{!snap && pr.state === 'open' ? (en ? 'Open at creation' : '创建时开放') :
          en ? ({ open: 'Open', merged: 'Merged', closed: 'Closed' })[pr.state] :
            ({ open: '开放中', merged: '已合并', closed: '已关闭' })[pr.state]}</span>
      </div> : thread && <h3>{en ? 'No PR linked' : '未关联 PR'}</h3>}
      <div className="m-pr-side__actions" role="group" aria-busy={busy || result.refreshing} aria-label={en ? 'PR actions' : 'PR 操作'}>
        {url && <button type="button" data-pr-copy="" aria-label={copyLabel} title={copyLabel} onClick={() => void copy()}>
          <Icon name="copy" size={15} /><span>{copyLabel}</span></button>}
        {canSync && <button type="button" data-pr-sync="" disabled={busy || result.refreshing} aria-label={syncLabel}
          title={syncLabel} onClick={() => void sync()}><Icon name="reload" size={15} /><span>{syncLabel}</span></button>}
        {online && !canSync && !result.loading && <button type="button" data-pr-reload="" disabled={busy || result.refreshing}
          aria-label={hostLabel} title={hostLabel} onClick={result.reload}><Icon name="reload" size={15} /><span>{hostLabel}</span></button>}
        {pr && review}
      </div>
    </div>
    {thread && !pr && <div className="m-pr-side__empty">
      {thread.branch && <div className="m-pr-side__branch"><Icon name="branch" size={15} /><code dir="auto">{thread.branch}</code></div>}
      {canReview && create && <p>{en ? 'Review changes and preview a PR before publishing.'
        : '核对变更后可预览 PR，确认后才会发布。'}</p>}
      {canReview && <div className="m-pr-side__links">
        {review}
        {compare && <Link data-pr-compare="" to={reviewPath(threadId, 'branch', null)}>
          <Icon name="branch" size={15} />{create ? (en ? 'Compare & draft PR' : '对比分支并拟写 PR') : (en ? 'Compare branches' : '对比分支')}</Link>}
      </div>}
    </div>}
    {pr && <>
      <h3 dir="auto">{url ? <a href={url} target="_blank" rel="noopener noreferrer">{pr.title} ↗</a> : pr.title}</h3>
      {snap ? <PrDetails pr={pr} snapshot={snap} en={en}
        items={writable && details?.url === pr.url && details.id === snap.id ? details.checks : snap.checks} /> :
        <p>{en ? 'Checks and conflicts have not been synced.' : '尚未同步检查和冲突状态。'}</p>}
    </>}
  </section>;
}

type Snapshot = NonNullable<PullRequest['snapshot']>;
const status = {
  passed: ['通过', 'Passed', 'success'], pending: ['进行中', 'Pending', 'accent'],
  failed: ['失败', 'Failed', 'danger'], skipped: ['已跳过', 'Skipped', 'neutral'], unknown: ['待确认', 'Unknown', 'neutral'],
} as const;
const order = { failed: 0, pending: 1, unknown: 2, passed: 3, skipped: 4 };

function PrDetails({ pr, snapshot, items, en }: {
  pr: PullRequest; snapshot: Snapshot; items: Snapshot['checks']; en: boolean;
}) {
  const summary = checks[pr.checks];
  const sorted = [...items].sort((a, b) => order[a.status] - order[b.status]);
  const at = new Date(snapshot.at);
  return <>
    <div className="m-pr-side__details" data-expanded={items.length > 0}>
      <div className="m-pr-side__checks">
        <h4 data-tone={summary[2]}>{summary[en ? 1 : 0]}{items.length > 0 && <span>{en ? items.length + ' total' : '共 ' + items.length + ' 项'}</span>}</h4>
        {items.length > 0 && <ul>{sorted.map((item, i) => {
          const label = status[item.status];
          const row = <><span dir="auto">{item.name}</span><span data-tone={label[2]}>{label[en ? 1 : 0]}</span></>;
          return <li key={JSON.stringify([snapshot.id, item.name, i])} data-pr-check={item.status}>
            {item.summary ? <details>
              <summary>{row}</summary>
              <p dir="auto">{item.summary}</p>
            </details> : <div>{row}</div>}
          </li>;
        })}</ul>}
      </div>
      <dl className="m-pr-side__facts">
        {pr.state === 'open' && <div><dt>{en ? 'Conflicts' : '合并冲突'}</dt>
          <dd data-tone={pr.hasConflicts ? 'danger' : 'neutral'}>{pr.hasConflicts === null ? (en ? 'Unknown' : '待确认') :
            pr.hasConflicts ? (en ? 'Detected' : '存在冲突') : (en ? 'None' : '无冲突')}</dd></div>}
        {snapshot.baseBranch && <div><dt>{en ? 'Target' : '目标分支'}</dt>
          <dd><code dir="auto">{snapshot.baseBranch}</code></dd></div>}
        {snapshot.head && <div><dt>{en ? 'Head commit' : '最新提交'}</dt>
          <dd><code title={snapshot.head}>{snapshot.head.slice(0, 10)}</code></dd></div>}
      </dl>
    </div>
    {snapshot.incomplete.length > 0 && <p role="status">
      {en ? 'Some checks or comments were not loaded.' : '部分检查或评论尚未载入。'}</p>}
    <div className="m-pr-side__time">{en ? 'Last sync' : '上次同步'}
      <time dateTime={at.toISOString()}>{at.toLocaleString(en ? 'en' : 'zh-CN')}</time>
    </div>
  </>;
}
