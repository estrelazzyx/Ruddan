import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { FindProps } from './Entry.tsx';
import { matches, rangeFor, moveMatch, type Match } from './matches.ts';
import './MessageFind.css';

function highlight(hit: Match, view: HTMLElement, reveal: boolean) {
  const range = rangeFor(hit);
  const row = hit.element;
  const name = 'ruddan-chat-hit';
  const marker = range && typeof Highlight !== 'undefined' && CSS.highlights ? new Highlight(range) : null;
  if (marker) CSS.highlights.set(name, marker);
  view.dataset.findHit = '';
  row.dataset.messageHit = marker ? 'range' : 'line';
  if (reveal) {
    const rect = range?.getBoundingClientRect() ?? row.getBoundingClientRect();
    const bounds = view.getBoundingClientRect();
    view.scrollTop += rect.top - bounds.top - Math.max(0, view.clientHeight - rect.height) / 2;
    const code = row.closest('pre');
    if (code) {
      const visible = code.getBoundingClientRect();
      if (rect.left < visible.left || rect.right > visible.right) {
        code.scrollLeft += rect.left - visible.left - Math.max(0, visible.width - rect.width) / 2;
      }
    }
  }
  return () => {
    delete view.dataset.findHit;
    delete row.dataset.messageHit;
    if (marker && CSS.highlights.get(name) === marker) CSS.highlights.delete(name);
  };
}

export function MessageFind({ viewport, feed, earlier, request, close }: FindProps) {
  const en = useLocale() === 'en';
  const [word, type] = useState(request.text ?? '');
  const [items, list] = useState<Match[]>([]);
  const [at, choose] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const last = useRef<Match | undefined>(undefined);
  const searchingBack = useRef(false);
  const reveal = useRef(true);
  useLayoutEffect(() => {
    if (request.text !== undefined) type(request.text);
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, [request]);

  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view) return;
    const next = matches(view, word);
    const previous = last.current;
    const kept = previous ? next.findIndex(m => m.element === previous.element && m.at === previous.at) : -1;
    const back = searchingBack.current && !feed.loadingOlder;
    if (back) searchingBack.current = false;
    const selected = kept < 0 ? next.length - 1 : back && kept > 0 ? kept - 1 : kept;
    if (kept < 0 || back) reveal.current = true;
    list(next);
    choose(selected);
  }, [viewport, feed.events, feed.loadingOlder, word]);

  useLayoutEffect(() => {
    const hit = items[at];
    last.current = hit;
    if (!viewport.current || !hit?.element.isConnected) return;
    const cleanup = highlight(hit, viewport.current, reveal.current);
    reveal.current = false;
    return cleanup;
  }, [viewport, items, at]);

  const move = (step: -1 | 1) => {
    if (!items.length) return;
    reveal.current = true;
    choose(moveMatch(items.length, at, step));
  };
  const label = en ? 'Find in this chat' : '查找当前对话';
  const before = en ? 'Previous match' : '上一处';
  const after = en ? 'Next match' : '下一处';
  const end = en ? 'Close find' : '关闭查找';
  const finish = () => {
    close();
    viewport.current?.focus({ preventScroll: true });
  };
  return <div role="search" aria-label={label} className="m-message-find" data-message-find=""
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.stopPropagation(); event.preventDefault(); finish();
      } else if (event.key === 'Enter' && event.target === input.current) {
        event.preventDefault(); event.stopPropagation(); move(event.shiftKey ? -1 : 1);
      }
    }}>
    <div>
      <input ref={input} type="text" value={word} aria-label={label} autoComplete="off" placeholder={label}
        onChange={event => {
          last.current = undefined;
          searchingBack.current = false;
          type(event.currentTarget.value);
        }} />
      <span role="status" data-message-count="" aria-live="polite">{word.trim() ?
        items.length ? (at + 1) + ' / ' + items.length : en ? 'No match' : '未找到' : ''}</span>
      <button type="button" aria-label={before} title={before} data-message-prev="" disabled={items.length < 2}
        onClick={() => move(-1)}><Icon name="down" size={15}/></button>
      <button type="button" aria-label={after} title={after} data-message-next="" disabled={items.length < 2}
        onClick={() => move(1)}><Icon name="down" size={15}/></button>
      <button type="button" aria-label={end} title={end} data-message-close="" onClick={finish}>
        <Icon name="close" size={15}/></button>
    </div>
    {(feed.hasMore || feed.error) && <div className="m-message-find__older">
      <span>{en ? 'Loaded messages only' : '仅查找已加载消息'}</span>
      <button type="button" disabled={feed.loadingOlder || feed.loading} data-message-older=""
        onClick={() => {
          // 到达第一条消息时按钮会消失，把键盘焦点交还输入框。
          input.current?.focus({ preventScroll: true });
          searchingBack.current = true;
          earlier();
        }}>
        {feed.loadingOlder ? en ? 'Loading…' : '读取中…' : feed.error ? en ? 'Retry' : '重试'
          : en ? 'Include earlier messages' : '查找更早消息'}</button>
    </div>}
  </div>;
}
