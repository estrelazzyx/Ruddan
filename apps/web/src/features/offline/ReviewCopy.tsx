import { ActualChanges } from '../review/package/ActualChanges.tsx';
import { useState } from 'react';
import { useLocale } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import { FileChanges } from '../review/package/FileChanges.tsx';
import { sources, type SavedReview } from './reviews.ts';

export function reviewLabel(review: SavedReview, en: boolean) {
  const source = sources.find(([value]) => value === review.source);
  const label = source?.[en ? 2 : 1] ?? review.source;
  return [label, review.turn ? '#' + review.turn : null, review.baseBranch, review.branch].filter(Boolean).join(' · ');
}

export function ReviewCopy({ review }: { review: SavedReview }) {
  const en = useLocale() === 'en';
  const [index, select] = useState(0);
  const file = review.files[index];
  return <>
    <Link to="/review">{en ? '← Saved items' : '← 离线内容'}</Link>
    <h1 className="m-offline__title">{review.title}</h1>
    <div className="m-review__bar">
      <strong>{reviewLabel(review, en)}</strong>
      {review.head && <code>{review.head.slice(0, 9)}</code>}
      <span className="m-offline__stats">
        <span>{review.files.length} {en ? 'files' : '个文件'}</span>
        <strong className="m-review__plus">+{review.additions}</strong>
        <strong className="m-review__minus">−{review.deletions}</strong>
      </span>
    </div>
    <small>{en ? 'Saved ' : '保存于 '}{new Date(review.savedAt).toLocaleString()}</small>
    <ActualChanges files={review.files} jump={index => {
      select(index);
      requestAnimationFrame(() => document.getElementById('review-file-title')?.focus());
    }} />
    <div className="m-review m-review__layout">
      <div className="m-review__files">
        {review.files.map((item, i) => <div className="m-review__file" data-selected={i === index} key={item.path}>
          <button type="button" aria-pressed={index === i} onClick={() => select(i)}>
            <span>{item.path}</span>
            <small><span className="m-review__plus">+{item.additions}</span> <span className="m-review__minus">−{item.deletions}</span></small>
          </button>
        </div>)}
      </div>
      {file && <FileChanges file={file} />}
    </div>
  </>;
}
