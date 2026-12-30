import { memo, useEffect, useRef, useState, type JSX } from 'react';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { copyText } from '../../../lib/clipboard.ts';
import { chatLinks } from './chat-links.ts';
import { inlineParts, messageParts, type TextPart } from './message-format.ts';
import './MessageBody.css';

function CopyButton({ text, code = false }: { text: string; code?: boolean }): JSX.Element {
  const en = useLocale() === 'en';
  const [result, setResult] = useState<boolean>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const click = useRef(0);
  useEffect(() => {
    setResult(undefined);
    return () => { ++click.current; clearTimeout(timer.current); };
  }, [text]);
  async function copy(): Promise<void> {
    const id = ++click.current;
    const ok = await copyText(text);
    if (click.current !== id) return;
    clearTimeout(timer.current);
    setResult(ok);
    timer.current = setTimeout(() => setResult(undefined), ok ? 1800 : 3500);
  }
  const label = code ? (en ? 'Copy code' : '复制代码') : (en ? 'Copy reply' : '复制回复');
  const notice = result === undefined ? undefined
    : result ? (en ? 'Copied' : '已复制') : (en ? 'Select text to copy' : '请选中文字手动复制');
  return <button type="button" className="m-icon-button m-copy" aria-label={notice ?? label}
    title={notice ?? label} data-notice={notice} onClick={() => void copy()}>
    <Icon name={result === true ? 'check' : 'copy'} size={15} />
    {notice && <span className="m-copy__status" role="status">{notice}</span>}
  </button>;
}

function links(text: string) {
  if (!/https?:/i.test(text)) return text;
  return chatLinks(text, globalThis.location?.origin ?? '')?.map((part, i) => typeof part === 'string' ? part :
    <a key={i} href={part.href} title={part.href} data-chat-url="" target="_blank" rel="noopener noreferrer" dir="auto">
      {part.text}{part.host && <small dir="ltr"> ↗ {part.host}</small>}
    </a>) ?? text;
}

function inline(text: string) {
  if (!text.includes('`') && !text.includes('**')) return links(text);
  return inlineParts(text).map((part, i) => {
    if (part.kind === 'code') return <code key={i}>{part.text}</code>;
    if (part.kind === 'strong') return <strong key={i}>{links(part.text)}</strong>;
    return links(part.text);
  });
}

function renderPart(part: TextPart, i: number) {
  switch (part.kind) {
    case 'paragraph': return <p key={i}>{inline(part.text)}</p>;
    case 'quote': return <blockquote key={i}>{inline(part.text)}</blockquote>;
    case 'heading': return <div key={i} role="heading" aria-level={Math.min(6, part.level + 1)}
      className="m-reply-title">{inline(part.text)}</div>;
    case 'list': {
      const items = part.items.map((item, j) => <li key={j}>{inline(item)}</li>);
      return part.start === undefined ? <ul key={i}>{items}</ul> : <ol key={i} start={part.start}>{items}</ol>;
    }
    case 'code':
      return <figure className="m-code-block" key={i}>
        <figcaption><span>{part.language}</span><CopyButton code text={part.text} /></figcaption>
        <pre tabIndex={0}><code>{part.text}</code></pre>
      </figure>;
  }
}

export function MessageTime({ at }: { at: number }) {
  const date = new Date(at);
  return <time className="m-msg__stamp" dateTime={date.toISOString()} title={date.toLocaleString()}>
    {date.toTimeString().slice(0, 5)}
  </time>;
}

export const MessageBody = memo(function MessageBody({ text, at }: { text: string; at?: number }): JSX.Element {
  const parts = messageParts(text);
  return <div className="m-msg m-msg--agent">
    {parts ? parts.map(renderPart) : <p>{links(text)}</p>}
    <CopyButton text={text} />
    {at !== undefined && <MessageTime at={at} />}
  </div>;
});
