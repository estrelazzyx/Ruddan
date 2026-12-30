import { useEffect, useRef, useState, type RefObject } from 'react';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { ThreadSummary } from '../../../lib/transport.ts';
import type { AssignmentOffer } from '../delegation/assignment.ts';
import { appendExcerpt } from '../delegation/excerpts.ts';
import { composerDraft } from './composer-drafts.ts';
import './ReplySelection.css';

type Excerpt = { range: Range; original: string; text: string };
interface Props {
  thread: ThreadSummary;
  input: RefObject<HTMLTextAreaElement | null>;
  side?: () => void;
  delegate?: (offer: AssignmentOffer) => void;
}

function element(node: Node) {
  return node instanceof Element ? node : node.parentElement;
}

// 只在此输入框对应的消息区内取一条助手回复，不能跨越工具、审批、子任务或另一侧的文字。
function readExcerpt(input: HTMLTextAreaElement | null): Excerpt | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const block = element(range.commonAncestorContainer)?.closest('.m-msg--agent');
  const log = input?.closest('.m-thread__conversation')?.querySelector('.m-transcript');
  if (!block || !log?.contains(block)) return null;
  for (const extra of block.querySelectorAll('button, time, figcaption')) {
    if (range.intersectsNode(extra)) return null;
  }
  const text = selection.toString().trim();
  return text ? { range: range.cloneRange(), original: range.toString(), text } : null;
}

export function ReplySelection({ thread, input, side, delegate }: Props) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const bar = useRef<HTMLDivElement>(null);
  const [excerpt, show] = useState<Excerpt | null>(null);
  const [problem, warn] = useState('');
  useEffect(() => {
    let frame = 0;
    const read = () => {
      if (bar.current?.contains(document.activeElement)) return;
      cancelAnimationFrame(frame);
      if (document.getSelection()?.isCollapsed) { show(null); return; }
      frame = requestAnimationFrame(() => {
        warn('');
        show(readExcerpt(input.current));
      });
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !bar.current) return;
      show(null);
      document.getSelection()?.removeAllRanges();
    };
    document.addEventListener('selectionchange', read);
    document.addEventListener('keydown', escape);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('selectionchange', read);
      document.removeEventListener('keydown', escape);
    };
  }, [input]);
  if (!excerpt) return null;
  const close = () => {
    show(null);
    document.getSelection()?.removeAllRanges();
  };
  const quote = (task: boolean) => {
    const { range, text, original } = excerpt;
    if (!range.commonAncestorContainer.isConnected || range.toString() !== original) {
      warn(en ? 'Reply changed. Select the text again.' : '回复已变化，请重新选择。');
      return;
    }
    const label = en ? 'Main chat · Agent' : '主对话 · 智能体';
    if (task) {
      delegate?.({ text: appendExcerpt('', label, text) });
    } else {
      const buffer = composerDraft(client, { id: 'side.' + thread.id, environmentId: thread.environmentId });
      const previous = buffer.read();
      if (previous.sending || previous.retryId) {
        warn(en ? 'Check the pending side message first.' : '请先核对上一条侧边消息。');
        return;
      }
      const next = appendExcerpt(previous.text, label, text);
      if (next.length > 60000) {
        warn(en ? 'Shorten the selection or the side draft.' : '请缩短选中内容或侧聊草稿。');
        return;
      }
      buffer.edit(next);
      side?.();
    }
    close();
  };
  return <div className="m-reply-selection" data-reply-selection="" ref={bar} role="group"
    aria-label={en ? 'Quote selection in a draft' : '在草稿里引用所选内容'}
    onPointerDown={e => e.preventDefault()}>
    <small>{en ? 'Quote selection' : '引用选中内容'}</small>
    {side && <button type="button" data-selection-side="" onClick={() => quote(false)}>
      <Icon name="asideChat" size={15} />{en ? 'Ask on side' : '侧边提问'}</button>}
    {delegate && <button type="button" data-selection-task="" onClick={() => quote(true)}>
      <Icon name="subtask" size={15} />{en ? 'Delegate' : '派给子对话'}</button>}
    <button type="button" data-selection-close="" onClick={close} aria-label={en ? 'Clear selection' : '取消选择'}>
      <Icon name="close" size={15} /></button>
    {problem && <span role="status">{problem}</span>}
  </div>;
}
