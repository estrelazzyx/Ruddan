import { useEffect, useMemo, useRef } from 'react';
import { Button } from '@marina/ui';
import { useTransport, useTransportStatus } from '../../app/transport.tsx';
import { useLocale } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import { useInboxEnvironments } from '../inbox/InboxEnvironments.tsx';
import { Compose } from './Compose.tsx';
import { QueueItem } from './QueueItem.tsx';
import { hasTabRows, savedOutbox, tabOnly } from './storage.ts';
import { ownerKey, targets } from './targets.ts';
import { useCatalogs, useQueue } from './useQueue.ts';
import './DispatchPage.css';

type Links = NonNullable<ReturnType<typeof useInboxEnvironments>>;

// 移除最后一台电脑后仍能清理本机记录，只在用户展开管理区时查询。
export async function hasRecords(links: Links, root: ReturnType<typeof useTransport>) {
  const owner = ownerKey(links.directory, root);
  if (!owner) return false;
  return hasTabRows(owner) || !!(await savedOutbox(owner).read()).length;
}

function Tasks({ links, owner, temporary }: { links: Links; owner: string; temporary: boolean }) {
  const en = useLocale() === 'en';
  const root = useTransport();
  const status = useTransportStatus();
  const queue = useQueue(owner, temporary);
  const list = useMemo(() => targets(links.directory, root, en ? 'Current environment' : '当前环境'),
    [links.directory, links.hosts, owner, root, status, en]);
  const { data, refresh } = useCatalogs(list);
  const feedback = useRef<HTMLDivElement>(null);
  const pendingHeader = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!queue.busy && (queue.note || queue.issue)) feedback.current?.scrollIntoView({ block: 'nearest' });
  }, [queue.busy, queue.note, queue.issue]);
  const pending = queue.rows?.filter(row => row.state !== 'sent') ?? [];
  const sent = queue.rows?.filter(row => row.state === 'sent').reverse() ?? [];
  const actor = root.session?.deviceId ?? 'local';
  return <>
    <header className="m-page-head">
      <h1>{en ? 'Send a task' : '跨环境派活'}</h1>
      <div className="m-dispatch__actions">
        {!!pending.length && <Button type="button" variant="secondary" size="sm" data-dispatch-jump=""
          onClick={() => { pendingHeader.current?.focus(); pendingHeader.current?.scrollIntoView({ block: 'start' }); }}>
          {en ? 'Outbox' : '待发'} · {pending.length}
        </Button>}
        <Button type="button" variant="ghost" size="sm" disabled={queue.busy} data-dispatch-refresh=""
          onClick={() => { queue.clearNote(); void queue.reload(); refresh(); }}>{en ? 'Refresh' : '刷新'}</Button>
      </div>
    </header>
    <div className="m-dispatch__intro">
      <p>{en ? 'A task starts a new supervised chat in the selected project.' : '在指定环境的项目中，新建一条监督模式的对话。'}</p>
      <Link className="m-action-link" to="/inbox?section=hosts">{en ? 'Manage environments' : '管理环境'}</Link>
    </div>
    {list.some(item => !item.primary)
      ? <Compose targets={list} queue={queue} data={data} temporary={temporary} />
      : links.hosts.some(host => host.dispatchSession && host.state === 'connecting') || !list.length
        ? <p role="status">{en ? 'Waiting for a connection…' : '等待环境连接…'}</p>
        : <p role="status">{en ? 'Connect another environment with control access to send tasks.' :
        '请先在「管理环境」中连接一台可完全控制的电脑。'}</p>}
    <div ref={feedback} className="m-dispatch__feedback">
      {queue.busy ? <p role="status">{en ? 'Checking the request…' : '正在核对请求…'}</p>
        : queue.issue ? <p role="alert">{queue.issue}</p>
          : queue.note && <p role="status" data-dispatch-note="">{queue.note}</p>}
    </div>
    {!!pending.length && <h2 ref={pendingHeader} tabIndex={-1}>{en ? 'Outbox' : '待发队列'} · {pending.length}</h2>}
    {pending.map(job => <QueueItem key={job.id + ':' + job.revision} job={job} targets={list} data={data} queue={queue} actor={actor} />)}
    {!!sent.length && <h2>{en ? 'Recently submitted' : '最近提交'}</h2>}
    {sent.map(job => <QueueItem key={job.id} job={job} targets={list} data={data} queue={queue} actor={actor} />)}
  </>;
}

export default function DispatchPage() {
  const en = useLocale() === 'en';
  const links = useInboxEnvironments();
  const root = useTransport();
  const owner = links && ownerKey(links.directory, root);
  const loading = links?.loading;
  const temporary = !!links && tabOnly(links.storageFailed, links.hosts.every(host => host.temporary));
  return <section className="m-page m-dispatch">
    {links && owner && !loading
      ? <Tasks key={owner + String(temporary)} links={links} owner={owner} temporary={temporary} />
      : <p role="status">{loading ? (en ? 'Loading…' : '正在读取配对环境…') :
        (en ? 'Device access changed.' : '设备访问权限已变化。')}</p>}
    <Link className="m-jump-back" to="/inbox">{en ? 'Back to inbox' : '返回收件箱'}</Link>
  </section>;
}
