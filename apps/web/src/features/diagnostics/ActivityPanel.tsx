import { useEffect, useId, useState } from 'react';
import { Badge, Button, Card } from '@marina/ui';
import { useTransport } from '../../app/transport.tsx';
import { useLocale } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import type { ActivityPage, ActivityQuery, Transport } from '../../lib/transport.ts';
import { toTransportError } from '../threads/shared/hooks.ts';
import { activityDuration, activityKey, activityQuery, appendActivity, defaultFilters, type ActivityFilters } from './activity.ts';
import { diagnosticsMessages } from './messages.ts';
import { useSectionFocus } from '../../lib/section-focus.ts';
import './activity.css';

interface View extends ActivityPage {
  transport: Transport;
  filters: ActivityFilters;
  query: ActivityQuery;
  loading: boolean;
  error?: 'denied' | 'unavailable';
}

const tone = { ok: 'success', pending: 'accent', failed: 'danger', unknown: 'neutral' } as const;
const states = { ok: ['完成', 'Completed'], pending: ['等待结果', 'Pending'], failed: ['失败', 'Failed'], unknown: ['状态未知', 'Unknown'] };
const kinds = { all: ['全部类型', 'All types'], command: ['命令', 'Commands'], tool: ['工具', 'Tools'] };

export function ActivityPanel({ hostTime }: { hostTime: number }) {
  const locale = useLocale();
  const en = locale === 'en';
  const id = useId();
  const toggle = useSectionFocus<HTMLButtonElement>('activity');
  const transport = useTransport();
  const [offset] = useState(() => hostTime - Date.now());
  const [view, setView] = useState<View | null>(null);
  const current = view?.transport === transport ? view : null;

  useEffect(() => {
    setView(null);
    return transport.subscribe(event => {
      if (event.type === 'connection.health' && event.state !== 'online') setView(null);
    });
  }, [transport]);

  // 只在用户展开、筛选、刷新或翻页时读取。收起即清空，迟到的回答不能填回旧内容。
  async function load(filters: ActivityFilters, query = activityQuery(filters, Date.now() + offset)) {
    if (!transport.supports('activity.list') || (transport.connectionState && transport.connectionState !== 'online')) return;
    const pending: View = { transport, query, filters, loading: true,
      items: query.before && current ? current.items : [], next: null };
    setView(pending);
    try {
      const page = await transport.call('activity.list', query);
      setView(previous => previous === pending
        ? { ...pending, ...appendActivity(pending.items, page, query), loading: false } : previous);
    } catch (error) {
      const code = toTransportError(error).code;
      const denied = code === 'permission_denied' || code === 'unauthorized';
      setView(previous => previous === pending ? {
        ...pending, items: denied ? [] : pending.items, loading: false, error: denied ? 'denied' : 'unavailable',
      } : previous);
    }
  }

  const untitled = en ? 'Untitled thread' : '未命名线程';
  return <Card padded className="m-activity">
    <h2 data-section="activity" data-index-title={diagnosticsMessages[locale].activityTitle}>
      <button ref={toggle} type="button" className="m-activity__toggle" aria-expanded={!!current} aria-controls={id}
        onClick={() => current ? setView(null) : void load(defaultFilters)}>
        {diagnosticsMessages[locale].activityTitle}
        <span>{en ? 'Tools, commands and durations' : '工具、命令与耗时'}</span>
      </button>
    </h2>
    <div id={id} hidden={!current}>
      {current && <div className="m-activity__body">
        <div className="m-diag__group-head">
          <div className="m-diag__range" role="group" aria-label={en ? 'Activity type' : '活动类型'}>
            {(['all', 'tool', 'command'] as const).map(kind => <button type="button" className="m-chip" key={kind}
              disabled={current.loading} aria-pressed={current.filters.kind === kind}
              onClick={() => void load({ ...current.filters, kind })}>{kinds[kind][en ? 1 : 0]}</button>)}
          </div>
          <div className="m-diag__range" role="group" aria-label={en ? 'Activity period' : '活动时间范围'}>
            {([1, 7, null] as const).map(days => <button type="button" className="m-chip" key={days ?? 'all'}
              disabled={current.loading} aria-pressed={current.filters.days === days}
              onClick={() => void load({ ...current.filters, days })}>{days === 1 ? (en ? '24 hours' : '24 小时')
                : days === 7 ? (en ? '7 days' : '7 天') : (en ? 'All time' : '不限时间')}</button>)}
          </div>
          <Button size="sm" disabled={current.loading} onClick={() => void load(current.filters)}>{en ? 'Refresh' : '刷新'}</Button>
        </div>
        {current.filters.thread && <div className="m-diag__group-head">
          <strong>{current.filters.thread.threadTitle || untitled}</strong>
          <Button size="sm" disabled={current.loading} onClick={() => void load({ ...current.filters, thread: undefined })}>
            {en ? 'All threads' : '查看全部线程'}
          </Button>
        </div>}
        <p className="m-form__hint">{en
          ? 'Observed durations use the interval between recorded events. Closing this section clears the list. Activity is excluded from exports.'
          : '观测耗时按两条事件记录的时间差计算。收起即清空列表，活动日志不随诊断包导出。'}</p>
        {current.items.length > 0 && <ol className="m-activity__list">
          {current.items.map(item => <li key={activityKey(item)}>
            <div className="m-activity__line">
              <Badge tone={tone[item.status]}>{states[item.status][en ? 1 : 0]}</Badge>
              <strong><bdi>{item.name}</bdi></strong>
              <span>{item.kind === 'tool' ? (en ? 'Tool' : '工具') : (en ? 'Command' : '命令')}</span>
              <span>{activityDuration(item, locale)}</span>
              <time dateTime={new Date(item.at).toISOString()}>{new Date(item.at).toLocaleString(locale)}</time>
            </div>
            {item.command ? <code dir="ltr">{item.command}</code> : item.kind === 'command' &&
              <span className="m-form__hint">{en ? 'Command text unavailable or hidden.' : '命令内容未提供或已隐藏。'}</span>}
            <div className="m-activity__line">
              <Link to={'/threads/' + encodeURIComponent(item.threadId)}><bdi>{item.threadTitle || untitled}</bdi></Link>
              {!current.filters.thread && <Button size="sm" variant="ghost" disabled={current.loading}
                onClick={() => void load({ ...current.filters, thread: { threadId: item.threadId, threadTitle: item.threadTitle } })}>
                {en ? 'Only this thread' : '仅看此线程'}
              </Button>}
            </div>
          </li>)}
        </ol>}
        {current.loading && <span role="status">{en ? 'Loading activity…' : '正在读取活动日志…'}</span>}
        {current.error && <div className="m-error" role="alert">
          {current.error === 'denied' ? (en ? 'This session cannot view activity.' : '当前会话无权查看活动日志。')
            : (en ? 'Could not load activity.' : '活动日志读取失败。')}
          {current.error !== 'denied' && <Button size="sm" onClick={() => void load(current.filters, current.query)}>{en ? 'Retry' : '重试'}</Button>}
        </div>}
        {!current.loading && !current.error && !current.items.length && !current.next &&
          <p role="status">{en ? 'No activity matches these filters.' : '没有符合筛选条件的活动。'}</p>}
        {current.next && <Button size="sm" onClick={() => void load(current.filters, { ...current.query, before: current.next! })}>
          {en ? 'Load more' : '加载更多'}
        </Button>}
      </div>}
    </div>
  </Card>;
}
