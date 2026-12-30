import { useLayoutEffect, useRef, useState } from 'react';
import { Button, Textarea } from '@marina/ui';
import type { ThreadEvent } from '../../../lib/transport.ts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Icon } from '../../../app/shell/Icon.tsx';
import { appendExcerpt, recentExcerpts, type Excerpt } from './excerpts.ts';
import './ContextPicker.css';

type Props = {
  threadId: string;
  events: readonly ThreadEvent[];
  prompt: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onClose: () => void;
};

export function ContextPicker({ threadId, events, prompt, disabled, onChange, onClose }: Props) {
  const en = useLocale() === 'en';
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = panel.current;
    el?.querySelector<HTMLElement>('select, button')?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }, []);
  const [messages] = useState(() => recentExcerpts(threadId, events));
  const [choice, select] = useState(messages[0]);
  const [draft, setDraft] = useState(choice?.text ?? '');
  const speaker = (m: Excerpt) => m.speaker === 'user' ? en ? 'You' : '你' : en ? 'Agent' : '智能体';
  const label = choice ? (en ? 'Parent chat · ' : '主对话 · ') + speaker(choice) : '';
  const next = appendExcerpt(prompt, label, draft);
  const large = next.length > 60000;
  const duplicate = draft.trim() && next === prompt;
  return <div ref={panel} className="m-task-context" data-task-context="" onChange={e => e.stopPropagation()}>
    {choice ? <>
      <label>{en ? 'Choose a recent message' : '选择一条最近的消息'}
        <select className="m-select" value={choice.seq} data-task-source="" disabled={disabled} onChange={e => {
          const selected = messages.find(m => m.seq === Number(e.target.value));
          if (selected) { select(selected); setDraft(selected.text); }
        }}>
          {messages.map(m => <option key={m.seq} value={m.seq}>{speaker(m)} · {m.text.trim().replace(/\s+/g, ' ').slice(0, 85)}</option>)}
        </select>
      </label>
      <label>{en ? 'Edit what to include' : '编辑要带入的文字'}
        <Textarea rows={4} dir="auto" data-task-excerpt="" value={draft} disabled={disabled}
          onChange={e => setDraft(e.target.value)} />
      </label>
      <small role="status">{large ? (en ? 'Shorten the excerpt to fit the assignment.' : '加入后超出任务说明长度，请缩短摘录。')
        : duplicate ? (en ? 'Already included.' : '这段文字已在任务说明中。')
        : en ? 'Only this text will be added. No attachments or tool output.' : '仅添加上方文字。附件和工具输出不会带入。'}</small>
    </> : <p>{en ? 'No messages to quote yet.' : '还没有可引用的消息。'}</p>}
    <div className="m-task-actions">
      <Button type="button" size="sm" variant="ghost" data-task-context-cancel="" onClick={onClose}>
        {en ? 'Cancel' : '取消'}</Button>
      {choice && <Button type="button" size="sm" data-task-add-context="" disabled={disabled || large || next === prompt}
        onClick={() => onChange(next)}><Icon name="plus" size={14}/>{en ? 'Add to assignment' : '加入任务说明'}</Button>}
    </div>
  </div>;
}
