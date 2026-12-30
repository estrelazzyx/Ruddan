import { useState } from 'react';
import { Icon } from '../../../app/shell/Icon.tsx';
import { Link } from '../../../lib/router.ts';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { DiffSource } from '../../../lib/transport.ts';
import { reviewPath, sources } from '../../offline/reviews.ts';
import { FileChanges } from '../../review/package/FileChanges.tsx';
import { useDebouncedCallback, useTransportCall, useTransportEvents } from '../shared/hooks.ts';

export function DiffPane({ threadId }: { threadId: string }) {
  const en = useLocale() === 'en';
  const [source, select] = useState<DiffSource>('uncommitted');
  const [current, pick] = useState('');
  const [filter, search] = useState('');
  const [open, show] = useState(true);
  const review = useTransportCall('change.get', { threadId, source }, [threadId, source]);
  const refresh = useDebouncedCallback(review.reload, 350);
  useTransportEvents(event => {
    if (event.type === 'thread.changed' && event.threadId === threadId) refresh();
  });
  const files = review.data?.pkg.diff ?? [];
  const match = filter.trim().toLowerCase();
  const filtered = match ? files.filter(f => f.path.toLowerCase().includes(match)) : files;
  const index = Math.max(0, filtered.findIndex(f => f.path === current));
  const file = filtered[index];
  const stats = files.reduce((sum, f) => ({ plus:sum.plus + f.additions, minus:sum.minus + f.deletions }), {plus:0,minus:0});
  const prev = en ? 'Previous changed file' : '上一个变更文件';
  const next = en ? 'Next changed file' : '下一个变更文件';
  return <section className="m-side-diff" data-side-diff="" aria-busy={review.refreshing}>
    <div className="m-side-tools m-side-diff__toolbar">
      <select className="m-select" aria-label={en ? 'Compare' : '比较范围'} value={source} onChange={e => {
        select(e.target.value as DiffSource);
        pick(''); search('');
      }}>
        {sources.map(([key, zh, english]) => <option key={key} value={key}>{en ? english : zh}</option>)}
      </select>
      <button type="button" className="m-icon-button" onClick={review.reload} disabled={review.refreshing}
        title={en ? 'Refresh' : '刷新'} aria-label={en ? 'Refresh' : '刷新'}><Icon name="reload" size={15} /></button>
      <Link to={reviewPath(threadId, source, null)} data-full-review="">{en ? 'Review' : '完整审查'} ↗</Link>
    </div>
    {review.error && <p role="alert" className="m-error">{review.error.message}</p>}
    {review.loading ? <p role="status">{en ? 'Loading…' : '正在读取变更…'}</p> : files.length > 0 ? <>
      <div className="m-diff-summary">
        <button type="button" data-diff-list="" aria-expanded={open} onClick={() => show(!open)}>
          <Icon name={open ? 'down' : 'right'} size={13} />
          {files.length}{en ? (files.length === 1 ? ' file' : ' files') : ' 个文件'}
          <span className="m-review__plus">+{stats.plus}</span>
          <span className="m-review__minus">−{stats.minus}</span>
        </button>
        {files.length > 1 && <div>
          <button type="button" className="m-icon-button" title={prev} aria-label={prev} disabled={!index}
            onClick={() => pick(filtered[index - 1]!.path)}><Icon name="up" size={14}/></button>
          <span aria-live="polite">{file ? index + 1 : 0}/{filtered.length}</span>
          <button type="button" className="m-icon-button" data-diff-next="" title={next} aria-label={next}
            disabled={index + 1 >= filtered.length} onClick={() => pick(filtered[index + 1]!.path)}><Icon name="down" size={14}/></button>
        </div>}
      </div>
      {((open && files.length > 3) || !!filter) && <input className="m-input" type="search" data-diff-search=""
        placeholder={en ? 'Filter file paths' : '筛选文件路径'} aria-label={en ? 'Filter file paths' : '筛选文件路径'}
        value={filter} onChange={e => search(e.currentTarget.value)}/>}
      {open && <div className="m-side-diff__list">{filtered.map(item =>
        <button key={item.path} type="button" title={item.path} aria-label={item.path} aria-pressed={item.path === file?.path}
          onClick={() => pick(item.path)}>
          <bdi>{item.path.slice(item.path.lastIndexOf('/') + 1)}</bdi>
          {item.path.includes('/') && <small>{item.path.slice(0,item.path.lastIndexOf('/'))}</small>}
          <span><span className="m-review__plus">+{item.additions}</span> <span className="m-review__minus">−{item.deletions}</span></span>
        </button>)}</div>}
      {file ? <FileChanges file={file} /> : <p className="m-form__hint">{en ? 'No matching files.' : '没有匹配的文件。'}</p>}
    </> : !review.error && <p className="m-form__hint">{en ? 'No changes in this range.' : '这个范围内没有变更。'}</p>}
  </section>;
}
