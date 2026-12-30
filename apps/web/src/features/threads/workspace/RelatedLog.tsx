import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useMessageFind } from '../find/Entry.tsx';
import { findMessages } from '../find/target.ts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { useTransport } from '../../../app/transport.tsx';
import { useThreadFeed, useTransportCall } from '../shared/hooks.ts';
import { appendExcerpt } from '../delegation/excerpts.ts';
import { buildBlocks } from '../detail/blocks.ts';
import { composerDraft } from '../detail/composer-drafts.ts';
import { MessageBody } from '../detail/MessageBody.tsx';
import { CheckpointRecovery } from '../detail/CheckpointRecovery.tsx';
import { PanelRequests, type PanelRecipient } from './PanelRequests.tsx';
import './RelatedLog.css';

type Chat = { id: string; environmentId: string };
type Props = { id: string; source: Chat; label: string; quote?: 'side' | 'child';
  retrySave?: { blocked: boolean; reload: () => void };
};

/** 主对话的订阅和列表不动，切换子对话只替换这个实例。 */
export function RelatedLog(props: Props) {
  const transport = useTransport();
  const { data, error, reload } = useTransportCall('thread.get', { threadId: props.id }, [props.id, !!props.retrySave]);
  const en = useLocale() === 'en';
  if (error) return <button className="m-action-link" type="button" onClick={reload}>
    {en ? 'Could not open messages. Retry' : '读取消息失败，重试'}</button>;
  if (!data) return <small role="status">{en ? 'Loading messages…' : '加载消息中…'}</small>;
  if (data.thread.environmentId !== props.source.environmentId || data.thread.id !== props.id) return null;
  const { thread } = data;
  const kind = thread.delegatedFrom === props.source.id ? 'child' : thread.sideOf === props.source.id ? 'side' : null;
  const peer: PanelRecipient | undefined = kind ? { kind, sourceId: props.source.id, environmentId: thread.environmentId,
    taskNumber: thread.taskNumber } : undefined;
  const save = kind === 'child' && !thread.isArchived && thread.statusReason === 'checkpoint-failed' &&
    transport.supports('checkpoint.list') && transport.supports('checkpoint.retry') ? props.retrySave : undefined;
  return <>
    {save && <CheckpointRecovery key={thread.id} thread={thread} blocked={save.blocked} onSaved={save.reload}/>}
    <LiveLog {...props} peer={peer} key={JSON.stringify([transport.session?.id, props.id])} seq={thread.lastSeq} />
  </>;
}

function LiveLog({ id, source, label, quote, seq, peer }: Props & { seq: number; peer?: PanelRecipient }) {
  const en = useLocale() === 'en';
  const feed = useThreadFeed(id, seq);
  const viewport = useRef<HTMLDivElement>(null);
  const [saved, save] = useVisitState<number | null>('scroll', null, 'log.' + source.id + '.' + id);
  const top = useRef(saved);
  const prepend = useRef(0);
  const [pinned, pin] = useState(saved === null);
  const [selected, select] = useState<number>();
  const rows = useMemo(() => buildBlocks(feed.events).filter(b =>
    b.kind === 'user' || b.kind === 'assistant' || b.kind === 'tool' ||
    b.kind === 'question' || b.kind === 'permission' || (b.kind === 'notice' && b.notice === 'error')), [feed.events]);
  const replies = useMemo(() => rows.filter(b => b.kind === 'assistant').filter(b => b.text.trim()).reverse(), [rows]);
  const reply = selected === undefined ? replies[0] : replies.find(b => b.seq === selected);
  const remember = () => {
    const el = viewport.current;
    if (!el) return;
    const end = el.scrollHeight - el.clientHeight - el.scrollTop <= 18;
    pin(end);
    top.current = end ? null : el.scrollTop;
  };
  useLayoutEffect(() => () => save(top.current), [save]);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || feed.loading) return;
    if (el.hasAttribute('data-find-hit')) { prepend.current = 0; return; }
    if (prepend.current && !feed.error) {
      top.current = (top.current ?? 0) + el.scrollHeight - prepend.current;
      prepend.current = 0;
    }
    el.scrollTop = top.current ?? el.scrollHeight;
  }, [feed.loading, feed.error, rows]);

  const earlier = () => {
    prepend.current = viewport.current?.scrollHeight ?? 0;
    feed.loadOlder();
  };
  const finder = useMessageFind(viewport, feed, earlier);

  const reveal = (seq: number) => {
    select(seq);
    const el = viewport.current;
    const bubble = el?.querySelector<HTMLElement>('[data-reply-seq="' + seq + '"]');
    if (el && bubble) {
      el.scrollTop += bubble.getBoundingClientRect().top - el.getBoundingClientRect().top - 6;
      remember();
    }
  };
  return <div className="m-related" data-related-log={id}>
    {finder}
    <div ref={viewport} className="m-related__scroll" role="region" aria-label={label} tabIndex={0} onScroll={remember}>
      {(feed.hasMore || feed.error) && <button type="button" className="m-action-link" onClick={earlier} disabled={feed.loadingOlder}>{feed.error ? (en ? 'Retry reading' : '重试读取') : en ? 'Earlier messages' : '查看较早消息'}</button>}
      {feed.loading ? <small>{en ? 'Loading…' : '正在加载…'}</small>
        : !rows.length && !feed.error && <small>{en ? 'Waiting for the first message…' : '等待第一条消息…'}</small>}
      {rows.map(b => b.kind === 'user' ? <div className="m-related__mine" dir="auto" key={b.seq}>{b.text}</div>
        : b.kind === 'assistant' ? <div key={b.seq} data-reply-seq={b.seq} data-selected={selected === b.seq || undefined}>
          <MessageBody text={b.text} at={b.at} />
        </div>
        : b.kind === 'tool' ? <details key={b.seq}><summary>{b.name}</summary><p dir="auto">{b.summary}</p></details>
        : b.kind === 'notice' ? ((b.message?.length ?? 0) > 180
          ? <details key={b.seq} className="m-related__error"><summary>{en ? 'Error details' : '查看错误详情'}</summary><p dir="auto">{b.message}</p></details>
          : <p className="m-related__error" key={b.seq}>{b.message}</p>)
        : <small key={b.seq}>{b.kind === 'permission' ? (en ? 'Approval requested' : '发起审批') : (en ? 'Question asked' : '发起提问')}</small>)}
    </div>
    {peer && <PanelRequests threadId={id} peer={peer} events={feed.events} live={feed.sync === 'live'}/>}
    {(!pinned || !!rows.length || feed.hasMore || feed.sync !== 'live') && <div className="m-related__tools">
      {!finder && <button type="button" data-related-find="" className="m-action-link" onClick={event => findMessages(event.currentTarget)}>
        {en ? 'Find' : '查找'}</button>}
      {feed.sync !== 'live' && <button className="m-action-link" type="button" onClick={feed.resync}>{en ? 'Sync' : '重新同步'}</button>}
      {!pinned && <button type="button" className="m-action-link" onClick={() => {
        const el = viewport.current;
        if (el) { el.scrollTop = el.scrollHeight; remember(); }
      }}>{en ? 'Latest' : '回到最新'}</button>}
      {quote && reply && <QuoteReply source={source} kind={quote} message={reply.text}>
        {replies.length > 1 && <select className="m-select" data-quote-source="" value={reply.seq}
          aria-label={en ? 'Choose a reply to quote' : '选择要引用的回复'} onChange={e => reveal(Number(e.target.value))}>
          {replies.map((b, index) => <option key={b.seq} value={b.seq}>
            {index === 0 ? (en ? 'Latest reply' : '最新回复') : b.text.trim().replace(/\s+/g, ' ').slice(0, 78)}
          </option>)}
        </select>}
      </QuoteReply>}
    </div>}
  </div>;
}

function QuoteReply({ source, kind, message, children }: {
  source: Chat; kind: 'child' | 'side'; message: string; children: React.ReactNode;
}) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const draft = useMemo(() => composerDraft(client, source), [client, client.session?.id, source.id, source.environmentId]);
  const state = useSyncExternalStore(draft.subscribe, draft.read);
  const from = kind === 'child' ? en ? 'Child reply' : '子对话回复' : en ? 'Side chat reply' : '侧边聊天回复';
  const added = state.text.trimEnd().endsWith(appendExcerpt('', from, message).trimEnd());
  return <>
    {children}
    <button type="button" className="m-action-link" data-quote-reply=""
      disabled={added || state.sending || !!state.retryId} onClick={() => {
        const current = draft.read();
        if (!current.sending && !current.retryId) draft.edit(appendExcerpt(current.text, from, message));
      }}>
      {added ? (en ? 'Added to draft' : '已加入主对话草稿') : en ? 'Quote in parent chat' : '引用回复到主对话'}
    </button>
    {state.retryId && <small role="status">{en ? 'Check the pending message in the parent chat first.' : '请先核对主对话上次发送的结果。'}</small>}
  </>;
}
