/**
 * 访客视图（FR-RMT-10）：别人用只读链接打开的页面。只有被分享的那一个线程的对话，实时更新；
 * 没有输入框、终端和操作按钮——这条连接本来就只有 thread:read，服务端也会拦。
 *
 * 相对路径 import 一律带扩展名。
 */
import { ConnectionHelp } from '../diagnostics/ConnectionHelp.tsx';
import { useEffect, useMemo, useState, type JSX } from 'react';
import { Badge, Button } from '@marina/ui';
import { useRemoteSession, useTransport, useTransportStatus } from '../../app/transport.tsx';
import { DEAD_LINK_CODES } from '../../lib/guest-auth.ts';
import { useT } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import type { InboxEntry, InboxKind, InboxResolution, SessionInfo } from '../../lib/transport.ts';
import { Transcript } from '../threads/detail/Transcript.tsx';
import { ThreadStatusBadge } from '../threads/shared/components.tsx';
import { useDebouncedCallback, useThreadFeed, useTransportCall, useTransportEvents } from '../threads/shared/hooks.ts';
import { sharedMessages } from '../threads/shared/messages.ts';
import { guestMessages } from './messages.ts';
import '../threads/detail/ThreadPage.css';
import './guest.css';

const KIND_LABEL: Record<InboxKind, 'kindApproval' | 'kindQuestion' | 'kindReview' | 'kindFailure' | 'kindWaiting'> = {
  approval: 'kindApproval',
  question: 'kindQuestion',
  review: 'kindReview',
  failed: 'kindFailure',
  waiting: 'kindWaiting',
};

export function GuestPage(): JSX.Element {
  const t = useT();
  const transport = useTransport();
  const session = useRemoteSession();
  // 握手的结果从这一次调用上看：链接失效、连不上，都会在这里报出来；连上了还能拿到环境的名字。
  const probe = useTransportCall('env.describe', {}, []);
  // 连接断了就再探一次：链接失效只有在重新握手时才会被发现，而那时不会有谁来告诉我们。
  useTransportEvents((event) => {
    if (event.type === 'connection.health' && event.state !== 'online') probe.reload();
  });
  const problem = probe.error;
  const dead = problem !== null && DEAD_LINK_CODES.has(problem.code) ? problem : null;

  if (dead) {
    return (
      <Notice tone="danger" title={t(guestMessages, 'deadTitle')} body={`${t(guestMessages, 'deadBody')}（${dead.message}）`} />
    );
  }
  if (session === undefined) {
    if (problem !== null) {
      const offline = problem.code === 'offline';
      return (
        <Notice
          tone="warning"
          title={t(guestMessages, offline ? 'offlineTitle' : 'connecting')}
          body={offline ? t(guestMessages, 'offlineBody') : problem.message}
          action={<Button onClick={() => { transport.connect?.(); probe.reload(); }}>{t(guestMessages, 'retry')}</Button>}
        />
      );
    }
    return <Notice title={t(guestMessages, 'connecting')} body={t(guestMessages, 'connectingHint')} />;
  }
  // 链接指向的是本机端口：那条连接不走握手，也就没有访客会话（null）。
  if (session === null || session.kind !== 'guest') {
    return (
      <Notice
        title={t(guestMessages, 'localTitle')}
        body={t(guestMessages, 'localBody')}
        action={<Link className="m-btn m-btn--primary" to="/threads">{t(guestMessages, 'openThreads')}</Link>}
      />
    );
  }
  return <GuestThread session={session} environment={probe.data?.name ?? ''} />;
}

function GuestThread(props: { session: SessionInfo; environment: string }): JSX.Element {
  const t = useT();
  const status = useTransportStatus();
  const threadId = props.session.guestThreadId ?? '';
  const summary = useTransportCall('thread.get', { threadId }, [threadId]);
  const feed = useThreadFeed(threadId, summary.data?.thread.lastSeq);
  const inbox = useTransportCall('inbox.list', {}, [threadId]);
  const reloadSummary = useDebouncedCallback(summary.reload, 200);
  useTransportEvents((event) => {
    if (event.type === 'thread.changed' && event.threadId === threadId) reloadSummary();
    if (event.type === 'inbox.changed') inbox.reload();
  });
  const items = useMemo(() => (inbox.data?.items ?? []).filter((item) => item.threadId === threadId), [inbox.data, threadId]);
  // 已经处理过的请求从历史里认出来，卡片上才显示得出结果。
  const resolved = useMemo(() => {
    const map = new Map<string, InboxResolution>();
    for (const event of feed.events) {
      if (event.payload.type !== 'inbox.resolved' || !event.payload.requestId) continue;
      map.set(event.payload.requestId, { ...event.payload.resolution, decidedBy: event.payload.by ?? '', decidedAt: event.at });
    }
    return map;
  }, [feed.events]);
  const thread = summary.data?.thread ?? null;

  if (!thread && !summary.loading) {
    return (
      <Notice
        tone="warning"
        title={t(guestMessages, summary.error ? 'loadFailed' : 'missingTitle')}
        body={summary.error ? summary.error.message : t(guestMessages, 'missingBody')}
        action={summary.error ? <Button onClick={summary.reload}>{t(guestMessages, 'retry')}</Button> : undefined}
      />
    );
  }

  return (
    <div className="m-page m-thread m-thread--live m-guest">
      <header className="m-guest__head">
        <div className="m-guest__bar">
          <span className="m-guest__brand">Ruddan</span>
          {props.environment ? <span className="m-guest__env">{props.environment}</span> : null}
          <Badge tone="info">{t(guestMessages, 'badge')}</Badge>
          <p className="m-connection" data-state={status} role="status">{t(guestMessages, status === 'online' ? 'connected' : status === 'offline' ? 'disconnected' : 'connecting')}</p>
        </div>
        <h1 className="m-guest__title">{thread?.title ?? '…'}</h1>
        <div className="m-thread__status-row">
          {thread ? <ThreadStatusBadge status={thread.status} reason={thread.statusReason} /> : null}
        </div>
      </header>
      {status === 'offline' && <ConnectionHelp />}

      {items.length > 0 ? (
        <section className="m-guest__pending" aria-label={t(guestMessages, 'pendingLabel')}>
          <span className="m-form__label">{t(guestMessages, 'pendingLabel')}</span>
          <ul className="m-guest__pending-list">
            {items.map((item: InboxEntry) => (
              <li key={item.id}>
                <Badge tone="warning">
                  {t(item.kind === 'waiting' ? guestMessages : sharedMessages, KIND_LABEL[item.kind])}
                </Badge>
                <span>{item.summary}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <Transcript
        key={`guest-${threadId}`}
        feed={feed}
        // 待办的卡片照常显示，但没有一件是这个人能点的：这条连接只读。
        pending={[]}
        resolved={resolved}
        busyItemId={null}
        onResolve={() => undefined}
      />
      <p className="m-guest__footer">{t(guestMessages, 'footer')}</p>
    </div>
  );
}

function Notice(props: { title: string; body?: string; tone?: 'warning' | 'danger'; action?: JSX.Element }): JSX.Element {
  return (
    <div className={`m-guest__notice${props.tone ? ` m-guest__notice--${props.tone}` : ''}`} role={props.tone ? 'alert' : 'status'}>
      <h1>{props.title}</h1>
      {props.body ? <p>{props.body}</p> : null}
      {props.action ?? null}
      {props.tone && <ConnectionHelp reason={props.tone === 'danger' ? 'unauthorized' : undefined} />}
    </div>
  );
}
