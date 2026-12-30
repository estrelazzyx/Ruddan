import { useEffect, useId, useState } from 'react';
import { Badge, Button } from '@marina/ui';
import { useTransport, useTransportStatus } from '../../app/transport.tsx';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { Link, navigate } from '../../lib/router.ts';
import { useInboxEnvironments } from '../inbox/InboxEnvironments.tsx';
import { noticeBatch, noticePath, noticeTarget, type QueueHint } from './policy.ts';
import { formatRelativeTime } from '../threads/shared/format.ts';
import { useDebouncedCallback, useNow, useTransportCall, useTransportEvents, toTransportError } from '../threads/shared/hooks.ts';
import { notificationMessages } from './messages.ts';

const kinds = { approval: 'kindApproval', question: 'kindQuestion', failed: 'kindFailed', ready: 'kindReady', quota: 'kindQuota' } as const;

export function NoticeHistory({ environmentId, label, hint }: {
  environmentId?: string; label?: string; hint: QueueHint | null;
}) {
  const locale = useLocale();
  const inboxHost = useInboxEnvironments()?.hosts.length ? environmentId : undefined;
  const en = locale === 'en';
  const t = useT();
  const now = useNow(20000);
  const heading = useId();
  const transport = useTransport();
  const online = useTransportStatus() === 'online';
  const [pages, setPages] = useState<number[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const cursor = pages.at(-1);
  const batch = hint && noticeBatch(hint, cursor);
  const result = useTransportCall('notification.list', batch?.params ??
    { newestFirst: true, limit: 30, ...(cursor ? { before: cursor } : {}) }, [cursor, hint?.after, hint?.count, batch?.params.before]);
  const reload = useDebouncedCallback(result.reload, 250);
  useTransportEvents(event => {
    if (event.type === 'inbox.changed' || event.type === 'thread.changed') reload();
  });
  useEffect(() => {
    if (!online) return;
    const timer = setInterval(result.reload, 20000);
    return () => clearInterval(timer);
  }, [result.reload, online]);
  // 私密提醒只回查确切的第一条。如果已过保留期，绝不能跳转到下一项甚至别的主机。
  const raw = result.data?.records ?? [];
  const rows = batch ? raw.filter(batch.includes) : raw;
  const first = rows[0];
  const last = raw.at(-1);
  const next = result.data?.hasMore && last ? (batch ? batch.next(last.revision) : last.revision) : undefined;
  const missing = hint && result.data && !rows.length && next === undefined;
  useEffect(() => {
    if (online && hint?.count === 1 && first && !missing) {
      navigate(noticeTarget(first, environmentId), { replace: true });
    }
  }, [hint?.count, online, first, missing, environmentId]);
  const unread = rows.filter(r => r.state === 'pending');
  const mark = async (ids: string[]) => {
    setBusy(true);
    setError('');
    try {
      await transport.call('notification.ack', { ids });
      result.reload();
    } catch (e) { setError(toTransportError(e).message); }
    finally { setBusy(false); }
  };
  const canAck = transport.supports('notification.ack');
  return <section className="m-settings__group m-notice-history" data-environment={environmentId} aria-labelledby={heading}>
    <div className="m-notice-actions">
      <h2 id={heading}>{label ? <bdi>{label}</bdi> : (en ? 'This environment' : '当前环境')}</h2>
      {canAck && unread.length > 0 && <Button size="sm" disabled={busy || !online} onClick={() => void mark(unread.map(i => i.id))}>
        {en ? 'Mark page as read' : '本页标为已读'} · {unread.length}
      </Button>}
    </div>
    <p className="m-form__hint">{en ? 'Reading a notification leaves the task in your ' : '标为已读后，待办仍在'}
      <Link to={noticePath('/inbox', inboxHost)}>
        {inboxHost ? (en ? 'inbox for this environment' : '本环境收件箱') : (en ? 'inbox' : '收件箱')}
      </Link>{en ? '. Resolved records stay for seven days.' : '。已处理记录保留七天。'}</p>
    {!online && <p role="status">{result.data
      ? (en ? 'Offline · Showing last synced notifications' : '已离线 · 仅显示上次同步的记录')
      : (en ? 'Offline · Notifications will load on reconnect' : '已离线，恢复连接后会加载通知。')}</p>}
    {online && (result.error || error) && <div className="m-error" role="alert">{result.error?.message || error}
      <Button size="sm" onClick={result.reload}>{en ? 'Refresh' : '刷新'}</Button></div>}
    {online && result.loading && <span role="status">{en ? 'Loading…' : '正在加载…'}</span>}
    {missing ? <p role="status">{en ? 'This notification is no longer available.' : '这条通知已失效，请查看完整记录。'}</p>
      : result.data && !rows.length && <p className="m-form__hint">{en ? 'No notifications yet' : '暂无通知记录'}</p>}
    {hint && hint.count > 1 && !missing && <p className="m-form__hint">
      {en ? 'Only records from this grouped alert are shown.' : '这里只显示本次合并提醒中的记录。'}
    </p>}
    <ul className="m-notice-log">
      {rows.map(row => <li key={row.id} className="m-notice-row" data-state={row.state}>
        <Link className="m-notice-log__item" to={noticeTarget(row, environmentId)}>
          <span><strong>{t(notificationMessages, kinds[row.kind])}</strong> · {row.threadTitle || (en ? 'Untitled thread' : '未命名线程')}</span>
          <time dateTime={new Date(row.at).toISOString()}>{formatRelativeTime(row.at, now, locale)}</time>
        </Link>
        {row.state === 'pending' && canAck
          ? <Button size="sm" disabled={busy || !online} onClick={() => void mark([row.id])}>{en ? 'Mark read' : '标为已读'}</Button>
          : <Badge tone={row.state === 'pending' ? 'accent' : 'neutral'}>{row.state === 'resolved'
            ? (en ? 'Resolved' : '已处理') : row.state === 'acknowledged' ? (en ? 'Read' : '已读') : (en ? 'Unread' : '未读')}</Badge>}
      </li>)}
    </ul>
    {hint?.count !== 1 && (pages.length > 0 || next !== undefined) && <div className="m-notice-actions">
      <Button size="sm" disabled={!online || !pages.length || result.loading} onClick={() => setPages(pages.slice(0, -1))}>{en ? 'Previous page' : '上一页'}</Button>
      <Button size="sm" disabled={!online || next === undefined || result.loading} onClick={() => next !== undefined && setPages([...pages, next])}>{en ? 'Next page' : '下一页'}</Button>
    </div>}
  </section>;
}
