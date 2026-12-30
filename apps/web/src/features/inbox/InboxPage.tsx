/**
 * 收件箱：首屏。汇总所有线程、所有环境的待办；审批与提问直接在卡片里处理，不用进线程（FR-INB-01 到 05）。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { Icon } from '../../app/shell/Icon.tsx';
import { Badge, Button, EmptyState, useToast } from '@marina/ui';
import { displayApprovalCommand } from '@marina/review-core/command-display';
import { useLocale, useT, type Translate } from '../../lib/i18n/index.ts';
import { inEnvironment, Link, navigate, useLocation } from '../../lib/router.ts';
import { useVisitState } from '../../lib/useVisitState.ts';
import { TransportProviderContext, useTransport } from '../../app/transportContext.ts';
import { aggregate, filterInbox, projectName, type InboxRow } from './aggregate.ts';
import { useInboxSources } from './InboxSources.tsx';
import { HostPanel } from './HostPanel.tsx';
import { openChatLink } from '../threads/new/chat-entry.ts';
import { resolveRequest } from '../threads/detail/composer-drafts.ts';
import { InboxStart } from './InboxStart.tsx';
import type { InboxEntry, InboxKind, InboxResponse } from '../../lib/transport.ts';
import { KIND_LABEL_KEY, KIND_TONE, RequestCard, WaitedText } from '../threads/shared/components.tsx';
import { toTransportError } from '../threads/shared/hooks.ts';
import { DiffIcon, SnoozeIcon } from '../threads/shared/icons.tsx';
import { formatClock } from '../threads/shared/format.ts';
import { sharedMessages } from '../threads/shared/messages.ts';
import { checkState } from '../threads/shared/verification.ts';
import { inboxMessages } from './messages.ts';
import './InboxPage.css';

const KINDS: readonly InboxKind[] = ['approval', 'question', 'waiting', 'review', 'failed'];
const MINUTE = 60_000;

/** 平日每半分钟更新等待时长，有即将恢复的待办时提前唤醒。所有主机共用一个计时器。 */
function useInboxTime(rows: readonly InboxRow[]) {
  const [tick, setTick] = useState(() => Date.now());
  const now = rows.reduce((time, row) => Math.max(time, row.source.received), tick);
  let next = tick + 30_000;
  for (const { localSnoozedUntil: until } of rows) {
    if (until !== null && until > now) next = Math.min(next, until);
  }
  useEffect(() => {
    const update = () => setTick(Date.now());
    const timer = window.setTimeout(update, Math.max(1, next - Date.now()));
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [next, tick]);
  return now;
}

export default function InboxPage(): JSX.Element {
  const transport = useTransport();
  const t = useT();
  const locale = useLocale();
  const { toast, dismiss } = useToast();
  // 连续处理时只保留最近的成功回执。切页时同时撤下它，失败提示仍留给用户查看。
  const [receipt, setReceipt] = useState<{ title: string; description: string | undefined }>();
  useLayoutEffect(() => {
    if (!receipt) return;
    const id = toast({ ...receipt, tone: 'success' });
    return () => dismiss(id);
  }, [receipt, toast, dismiss]);
  const { sources, errors, readers, links, loading: isLoading, rootId, rootName, status } = useInboxSources();
  const [filter, setFilter] = useVisitState<InboxKind | 'all'>('inbox.kind', 'all');
  const [showSnoozed, setShowSnoozed] = useVisitState('inbox.snoozed', false);
  const [draft] = useVisitState('message', '', 'home');
  const [draftTitle] = useVisitState('title', '', 'home');
  const [starting, setStarting] = useState(false);
  const [handled, setHandled] = useState<ReadonlySet<string>>(new Set());
  const pending = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const { query } = useLocation();
  const target = query.get('item');
  const invalidLink = query.getAll('env').length > 1 || query.getAll('item').length > 1 || query.get('env') === '' || target === '';
  // 手选来源与通知使用同一个地址，浏览器返回时也能恢复该环境。
  const activeEnvironment = query.get('env') ?? '';
  const [project, setProject] = useVisitState<string | null>('inbox.project', '');
  useLayoutEffect(() => {
    // 通知要直达对应的卡片。普通后退保留原有条件，不在重新挂载时清空。
    if (target) { setShowSnoozed(false); setProject(''); setFilter('all'); }
  }, [target, activeEnvironment]);
  const rows = aggregate(sources, handled);
  const now = useInboxTime(rows);
  // 指定的环境不可用时保留范围，不能显示另一台主机上的同名事项。
  const missing = !!activeEnvironment && activeEnvironment !== rootId && !links?.hosts.some(h => h.id === activeEnvironment);
  // 手动筛选后撤下旧定位，确保再次点开同一提醒时还能恢复并聚焦卡片。
  const clearTarget = (env = activeEnvironment) => {
    if (target || env !== activeEnvironment) {
      navigate('/inbox' + (env ? '?env=' + encodeURIComponent(env) : ''), { replace: true });
    }
  };
  const unavailable = activeEnvironment && (missing || links?.hosts.some(h => h.id === activeEnvironment &&
    (h.state === 'revoked' || h.state === 'blocked')));
  const loading = isLoading(activeEnvironment);
  const partial = activeEnvironment
    ? !sources.some(s => s.id === activeEnvironment && s.online && s.data)
    : links?.loading || links?.storageFailed || sources.length < (links?.hosts.length ?? 0) + 1 ||
      sources.some(s => !s.online || !s.data);
  const projects = [...new Set(rows.flatMap(({ item }) =>
    !activeEnvironment || activeEnvironment === item.environmentId ? [item.projectRoot] : []))].sort();
  // 所选项目的最后一项处理完后，保留筛选与清空入口，避免跳到其他项目。
  if (project !== '' && !projects.includes(project)) projects.push(project);
  const focused = target ? rows.find(({ item, source }) =>
    item.id === target && (activeEnvironment ? item.environmentId === activeEnvironment : !source.linked)) : undefined;
  const { items, total, counts, snoozed, hidden } =
    filterInbox(rows, now, activeEnvironment, project, filter, showSnoozed, focused?.key);
  useEffect(() => {
    if (!loading && !partial && !snoozed) setShowSnoozed(false);
  }, [loading, partial, snoozed]);
  const filtered = filter !== 'all' || !!activeEnvironment || project !== '';
  const allClear = !filtered && !target && !invalidLink && !loading && !partial &&
    !errors.length && !rows.length && !snoozed && !showSnoozed;
  const localHome = transport.kind === 'live' && transport.session === null && !activeEnvironment;
  const quickStart = localHome && allClear && !links?.hosts.length && status === 'online' &&
    transport.supports('thread.create') && transport.supports('thread.send') && transport.supports('provider.adapters');
  // 来了新待办时保留正在编辑的内容，并让待办照常显示。配对端不挂载本机表单。
  const showStart = localHome && (quickStart || starting || !!draft || !!draftTitle);
  // 单一类别的「全部」和类别筛选指向同一组卡片。定位、筛选或多环境时始终保留切换入口。
  const showKinds = !allClear && (!!target || filtered || !!links?.hosts.length ||
    KINDS.filter(kind => counts[kind] > 0).length > 1);
  const en = locale === 'en';

  // 行与操作都按来源区分。同名待办、同一主机重配后的待办不能共用操作状态。
  const act = async (row: InboxRow, action: () => Promise<unknown>, hide = false, response?: InboxResponse) => {
    const { key, item, source } = row;
    if (pending.current.has(key) || !source.online || (source.client.kind === 'live' && source.client.connectionState !== 'online')) return;
    // 回执可能在切到另一台主机后才显示，来源取自操作时的卡片。
    const description = source.linked || links?.hosts.length ? source.name || item.environmentId : undefined;
    pending.current.add(key);
    setBusy(new Set(pending.current));
    try {
      await action();
      source.reload();
      if (hide) {
        setHandled(previous => new Set(previous).add(key));
        setReceipt({ title: resolvedToast(t, item, response), description });
      }
    } catch (error) {
      toast({ title: t(inboxMessages, 'resolveFailed', { message: toTransportError(error).message }), description, tone: 'danger' });
    } finally {
      pending.current.delete(key);
      setBusy(new Set(pending.current));
    }
  };
  const resolve = (row: InboxRow, response?: InboxResponse) => act(row, () => response
    ? resolveRequest(row.source.client, row.item, response)
    : row.source.client.call('inbox.dismiss', { itemId: row.item.id }), true, response);
  const snooze = (row: InboxRow, ms: number) => act(row, async () => {
    if (!ms) return row.source.client.call('inbox.unsnooze', { itemId: row.item.id });
    const address = location.hash;
    await row.source.client.call('inbox.snooze', { itemId: row.item.id, until: Date.now() + row.hostOffsetMs + ms });
    // 从通知进入后主动收起这张卡，取消临时定位。等待回执期间切走则不改变新页面。
    if (row === focused && location.hash === address) clearTarget();
  });

  if (invalidLink) {
    return <div className="m-page m-inbox">
      <header className="m-page-head"><h1>{t(inboxMessages, 'title')}</h1></header>
      <p role="status" className="m-inbox-unavailable">{en ? 'This inbox link is invalid.' : '这条待办链接无效。'}</p>
      <Link to="/inbox">{en ? 'Back to inbox' : '返回收件箱'}</Link>
    </div>;
  }
  return (
    <div className="m-page m-inbox" data-clear={quickStart || undefined}>
      {!quickStart && <header className="m-page-head">
        <h1>
          {t(inboxMessages, 'title')}
          {total > 0 ? <span className="m-page-head__count">{t(inboxMessages, 'count', { count: total })}</span> : null}
        </h1>
        {!showStart && transport.supports('thread.create') && <Link className="m-inbox-compose" to="/threads?new=1" onClick={openChatLink}>
          <Icon name="compose" size={16} /> {en ? 'New chat' : '新对话'}
        </Link>}
      </header>}

      {readers}
      <div className="m-inbox-bar">
        <HostPanel rootName={rootName} online={status === 'online'} />
        {((links?.hosts.length ?? 0) > 0 || activeEnvironment || projects.length > 1 || project !== '') && (
          <div className="m-inbox-filters">
            {(links?.hosts.length || activeEnvironment) ? (
              <select className="m-inbox-filter-env" value={activeEnvironment} aria-label={en ? 'Environment' : '环境'}
                onChange={e => { clearTarget(e.target.value); setProject(''); setShowSnoozed(false); }}>
                <option value="">{en ? 'All environments' : '全部环境'}</option>
                {rootId && <option value={rootId}>{rootName} · {location.host}</option>}
                {missing && activeEnvironment && <option value={activeEnvironment} disabled>
                  {links?.loading ? (en ? 'Connecting…' : '连接中…') : (en ? 'Unavailable environment' : '环境不可用')}
                </option>}
                {links?.hosts.map(h => <option key={h.id} value={h.id} disabled={h.state === 'revoked'}>{h.name} · {new URL(h.url).host}</option>)}
              </select>
            ) : null}
            {(projects.length > 1 || project !== '') && (
              <select className="m-inbox-filter-project" value={project ?? 'temporary'} aria-label={en ? 'Project' : '项目'}
                onChange={e => { clearTarget(); setProject(e.target.value === 'temporary' ? null : e.target.value); }}>
                <option value="">{en ? 'All projects' : '全部项目'}</option>
                {projects.map(root => <option key={root ?? 'temporary'} value={root ?? 'temporary'}>
                  {root ?? (en ? 'Temporary threads' : '临时线程')}
                </option>)}
              </select>
            )}
          </div>
        )}
      </div>
      {showKinds && <div className="m-chips" role="group" aria-label={t(inboxMessages, 'all')}>
        <button type="button" className="m-chip" aria-pressed={filter === 'all'} onClick={() => { clearTarget(); setFilter('all'); }}>
          {t(inboxMessages, 'all')}
          <span className="m-chip__count">{total}</span>
        </button>
        {KINDS.filter(kind => counts[kind] > 0 || kind === filter).map((kind) => (
          <button key={kind} type="button" className="m-chip" aria-pressed={filter === kind} onClick={() => { clearTarget(); setFilter(kind); }}>
            {t(sharedMessages, KIND_LABEL_KEY[kind])}
            <span className="m-chip__count">{counts[kind]}</span>
          </button>
        ))}
      </div>}

      {errors.map(({ name, error, retry }, i) =>
        <div key={i} className="m-error" role="alert">
          <span>{name} · {t(inboxMessages, 'loadFailed')}</span>
          <p className="m-error__detail">{error.message}</p>
          <Button onClick={retry}>{t(inboxMessages, 'retry')}</Button>
        </div>
      )}

      {loading && items.length === 0 ? (
        <div className="m-skeleton" aria-hidden>
          <div className="m-skeleton__row" />
          <div className="m-skeleton__row" />
        </div>
      ) : null}

      {showStart && <InboxStart key={rootId} empty={!!quickStart} keep={() => setStarting(true)} close={() => setStarting(false)} />}

      {!loading && unavailable ? (
        <p role="status" className="m-inbox-unavailable">{en ? 'The source environment is unavailable. Check its connection above.'
          : '待办来源环境不可用，请检查上方的环境连接。'}</p>
      ) : !loading && !errors.length && items.length === 0 && (!showStart || !allClear) ? (
        <EmptyState
          title={<><Icon name="inbox" size={25} />{t(inboxMessages, partial ? 'emptyPartialTitle' : filtered ? 'emptyFilteredTitle' : 'emptyTitle')}</>}
          description={
            !filtered && !partial
              ? snoozed > 0
                ? t(inboxMessages, 'emptySnoozedHint', { count: snoozed })
                : t(inboxMessages, 'emptyBody')
              : null
          }
          action={
            hidden > 0 ? (
              <Button onClick={() => setShowSnoozed(true)}>{t(inboxMessages, 'showSnoozed')}</Button>
            ) : !filtered ? (
              <Link className="m-btn m-btn--secondary" to="/threads">
                {t(inboxMessages, 'goThreads')}
              </Link>
            ) : null
          }
        />
      ) : null}

      {hidden > 0 && items.length > 0 ? (
        <Button variant="ghost" size="sm" onClick={() => setShowSnoozed(true)}>
          {t(inboxMessages, 'showSnoozed')} ({hidden})
        </Button>
      ) : null}
      {snoozed > 0 && hidden === 0 ? (
        <Button variant="ghost" size="sm" onClick={() => { clearTarget(); setShowSnoozed(false); }}>
          {t(inboxMessages, 'hideSnoozed')}
        </Button>
      ) : null}

      {target && !loading && !errors.length && !focused &&
        sources.some(s => s.online && s.data && (activeEnvironment ? s.id === activeEnvironment : !s.linked)) &&
        <p role="status">{en ? 'This item has already been handled or withdrawn.' : '这条待办已处理或已撤回。'}</p>}
      <div className="m-inbox__list">
        {items.map(row => <TransportProviderContext.Provider key={row.key} value={row.source.client}>
          <InboxCard highlighted={row === focused} environmentName={row.source.name || row.item.environmentId}
            received={row.source.received} localSnoozedUntil={row.localSnoozedUntil}
            origin={row.source.linked || (links?.hosts.length && activeEnvironment) ? row.source.id : null} online={row.source.online}
            item={row.item} now={now} busy={busy.has(row.key)}
            onResolve={response => resolve(row, response)} onSnooze={ms => snooze(row, ms)} />
        </TransportProviderContext.Provider>)}
      </div>
    </div>
  );
}

function resolvedToast(t: Translate, item: InboxEntry, response: InboxResponse | undefined): string {
  if (item.kind === 'question') return t(inboxMessages, 'toastAnswered');
  if (item.kind === 'approval') {
    if (response && 'text' in response) return t(inboxMessages, 'toastDeniedWithFeedback');
    const behavior = item.options?.find((option) => option.id === (response && 'optionId' in response ? response.optionId : ''))?.behavior;
    return t(inboxMessages, behavior === 'deny' ? 'toastDenied' : behavior === 'allow' ? 'toastApproved' : 'toastApprovalSent');
  }
  return t(inboxMessages, 'toastDismissed');
}

function InboxCard(props: {
  highlighted: boolean;
  item: InboxEntry;
  environmentName: string;
  received: number;
  localSnoozedUntil: number | null;
  now: number;
  busy: boolean;
  origin: string | null;
  online: boolean;
  onResolve: (response?: InboxResponse) => Promise<void>;
  onSnooze: (ms: number) => Promise<void>;
}): JSX.Element {
  const t = useT();
  const locale = useLocale();
  const { item, environmentName } = props;
  const transport = useTransport();
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!props.highlighted || !card.current) return;
    const frame = requestAnimationFrame(() => {
      card.current?.focus({ preventScroll: true });
      card.current?.scrollIntoView({ block: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [props.highlighted]);
  const threadPath = inEnvironment('/threads/' + encodeURIComponent(item.threadId), props.origin);
  const reviewPath = inEnvironment('/review/' + encodeURIComponent(item.threadId), props.origin);
  const isRequest = item.kind === 'approval' || item.kind === 'question';
  const check = item.kind === 'review' && item.verification ? checkState('verify:' + item.verification, locale === 'en') : null;
  const snoozing = (props.localSnoozedUntil ?? 0) > props.now;

  return (
    <article ref={card} data-environment={item.environmentId} tabIndex={props.highlighted ? -1 : undefined} data-target={props.highlighted || undefined} className={cxKind('m-inbox__card', item.kind)} aria-busy={props.busy || undefined}>
      <div className="m-inbox__card-head">
        <Badge tone={check?.tone ?? KIND_TONE[item.kind]}>{t(sharedMessages, KIND_LABEL_KEY[item.kind])}</Badge>
        <WaitedText from={props.received - item.waitedMs} now={props.now} />
        {(transport.kind !== 'live' || transport.supports(snoozing ? 'inbox.unsnooze' : 'inbox.snooze')) && (snoozing ? <Button size="sm" disabled={props.busy || !props.online} onClick={() => void props.onSnooze(0)}>
          {locale === 'en' ? 'Unsnooze' : '恢复提醒'}
        </Button> : <SnoozeMenu
          disabled={props.busy || !props.online}
          onSnooze={(ms) => void props.onSnooze(ms)}
        />)}
      </div>

      <Link className="m-inbox__thread" to={threadPath}>
        {item.threadTitle}
      </Link>
      <div className="m-inbox__meta">
        {item.projectRoot ? <span role="group" title={item.projectRoot} aria-label={item.projectRoot} dir="auto">
          {projectName(item.projectRoot)}
        </span> : <span>{locale === 'en' ? 'Temporary thread' : '临时线程'}</span>}
        <span aria-hidden>·</span>
        <span>{environmentName}</span>
        {snoozing ? (
          <>
            <span aria-hidden>·</span>
            <span>{t(inboxMessages, 'snoozedUntil', { time: formatClock(props.localSnoozedUntil ?? 0, locale) })}</span>
          </>
        ) : null}
      </div>

      {isRequest ? (
        <RequestCard
          item={item}
          plain
          kind={item.kind === 'question' ? 'question' : 'approval'}
          summary={item.summary}
          options={item.options}
          command={displayApprovalCommand(item.command)}
          files={item.paths}
          sourceName={item.agentName}
          busy={props.busy}
          onPick={(optionId) => void props.onResolve({ optionId })}
          onText={(text) => void props.onResolve({ text })}
        />
      ) : (
        <>
          <p className="m-inbox__summary" data-verification={check?.status}>
            {check && locale === 'en' ? check.description : item.summary}
          </p>
          {item.kind === 'failed' ? <p className="m-inbox__detail">{t(inboxMessages, 'failureDetail')}</p> : null}
          <div className="m-inbox__actions">
            {item.kind === 'review' && transport.supports('change.get') ? (
              <Link className="m-btn m-btn--primary m-btn--sm" to={reviewPath}>
                <DiffIcon />
                {t(inboxMessages, 'reviewChanges')}
              </Link>
            ) : null}
            <Link className="m-btn m-btn--secondary m-btn--sm" to={threadPath}>
              {t(inboxMessages, 'openThread')}
            </Link>
            {(transport.kind !== 'live' || transport.supports('inbox.dismiss')) && <Button size="sm" variant="ghost" disabled={props.busy || !props.online} onClick={() => void props.onResolve(undefined)}>
              {t(inboxMessages, 'dismiss')}
            </Button>}
          </div>
        </>
      )}
    </article>
  );
}

function cxKind(base: string, kind: InboxKind): string {
  return `${base} ${base}--${kind}`;
}

function SnoozeMenu(props: { disabled: boolean; onSnooze: (ms: number) => void }): JSX.Element {
  const t = useT();
  const ref = useRef<HTMLDetailsElement>(null);
  const pick = (ms: number): void => {
    ref.current?.removeAttribute('open');
    props.onSnooze(ms);
  };
  return (
    <details className="m-snooze" ref={ref}>
      <summary className="m-btn m-btn--ghost m-btn--sm" aria-label={t(inboxMessages, 'snooze')}>
        <SnoozeIcon />
        <span className="m-snooze__label">{t(inboxMessages, 'snooze')}</span>
      </summary>
      <div className="m-menu" role="group" aria-label={t(inboxMessages, 'snooze')}>
        <button type="button" className="m-menu__item" disabled={props.disabled} onClick={() => pick(15 * MINUTE)}>
          {t(inboxMessages, 'snoozeSoon')}
        </button>
        <button type="button" className="m-menu__item" disabled={props.disabled} onClick={() => pick(60 * MINUTE)}>
          {t(inboxMessages, 'snoozeHour')}
        </button>
        <button type="button" className="m-menu__item" disabled={props.disabled} onClick={() => pick(24 * 60 * MINUTE)}>
          {t(inboxMessages, 'snoozeTomorrow')}
        </button>
      </div>
    </details>
  );
}
