import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { Button } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { ThreadSummary } from '../../../lib/transport.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { composerDraft } from '../detail/composer-drafts.ts';
import { joinAssignment, type AssignmentOffer } from './assignment.ts';
import './TaskOffer.css';

// 在已获准新建的来源面板内交接。不能把选中文字或指令带去另一个已配对的环境。
export function TaskOffer({ thread, offer, done }: {
  thread: ThreadSummary;
  offer: AssignmentOffer;
  done: () => void;
}) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const scope = 'tasks.' + thread.id;
  const [draft, write] = useVisitState('prompt', '', scope);
  const [busy] = useVisitState('new.busy', false, scope);
  const [retry] = useVisitState<unknown>('new.attempt', null, scope);
  const [host, selectHost] = useVisitState('host', '', 'delegate.' + thread.id);
  const [sending] = useVisitState('sending', false, 'delegate.' + thread.id);
  const panel = useRef<HTMLDivElement>(null);
  const next = joinAssignment(draft, offer.text);
  const blocked = busy || sending || !!retry;
  const long = next.length > 60000;
  const confirm = !!host || (!!draft.trim() && draft !== next);
  const main = useMemo(() => composerDraft(client, thread), [client, thread]);
  const message = useSyncExternalStore(main.subscribe, main.read);
  const current = !offer.command || (message.text === offer.command && !message.sending && !message.retryId);

  function accept() {
    if (blocked || long || !current || main.read() !== message) return;
    selectHost('');
    write(next);
    if (offer.command) main.edit('');
    done();
  }
  useLayoutEffect(() => {
    // 组件按提议挂载，只在第一次尝试自动放入空白草稿。此前如有旧稿或发送未决，等用户选择。
    if (!confirm && !blocked && !long && current) accept();
    else {
      panel.current?.focus({preventScroll: true});
      panel.current?.scrollIntoView({block: 'nearest'});
    }
  }, [offer]);

  return <div ref={panel} className="m-task-offer" tabIndex={-1} data-offer-task="">
    <strong>{en ? 'Draft in this environment' : '当前环境的子任务草稿'}</strong>
    {!current ? <p role="status">{en ? 'Your original message changed. Select it again.' : '原输入已修改，请重新选择。'}</p>
      : blocked ? <p role="status">{en ? 'Check the previous assignment first.' : '请先核对上次委派的回执。'}</p>
      : long ? <p role="status">{en ? 'Too long. Shorten the draft before adding text.' : '超出任务说明长度，请先缩短文字。'}</p>
      : <>
        {host && <p>{en ? 'This will switch to the current environment. Your remote draft stays separate.'
          : '使用这段文字会切回当前环境。远端草稿单独保留。'}</p>}
        {draft && <><small>{en ? 'Existing draft' : '已有草稿'}</small><pre dir="auto">{draft}</pre></>}
        <small>{en ? 'Add from chat' : '从对话带入'}</small>
        <pre dir="auto">{offer.text}</pre>
      </>}
    <div className="m-task-actions">
      <Button type="button" size="sm" variant="ghost" data-offer-keep="" onClick={done}>
        {en ? 'Keep original' : '保留原稿'}</Button>
      {!long && !blocked && current && <Button type="button" size="sm" variant="secondary" data-offer-append="" onClick={accept}>
        {draft && draft !== next ? (en ? 'Append to draft' : '追加到草稿') : (en ? 'Use in this environment' : '在当前环境起草')}</Button>}
    </div>
  </div>;
}
