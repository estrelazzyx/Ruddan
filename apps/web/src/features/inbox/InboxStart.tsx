import { useState } from 'react';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { Link, navigate } from '../../lib/router.ts';
import { useLazyComponent } from '../../lib/useLazyComponent.ts';
import { Icon } from '../../app/shell/Icon.tsx';
import { newThreadMessages } from '../threads/new/messages.ts';
import './InboxStart.css';

const loadForm = () => import('../threads/new/LiveThreadForm.tsx').then(module => module.LiveThreadForm);

export function InboxStart({ empty, keep, close }: { empty: boolean; keep: () => void; close: () => void }) {
  const en = useLocale() === 'en';
  const t = useT();
  const { Component: Form, failed, retry } = useLazyComponent(loadForm);
  const [folded, fold] = useState(false);
  const hidden = !empty && folded;
  return <section className="m-start" aria-label={en ? 'New chat' : '新对话'} data-compact={!empty || undefined}>
    <div className="m-start__header">
      {empty ? <h1>{en ? 'What would you like to do?' : '今天想做什么？'}</h1> : <>
        <h2>{en ? 'Your draft' : '对话草稿'}</h2>
        <button type="button" className="m-start__fold" aria-expanded={!hidden} onClick={() => fold(!folded)}>
          {hidden ? (en ? 'Resume draft' : '继续编辑') : (en ? 'Collapse' : '收起草稿')}
          <Icon name={hidden ? 'down' : 'up'} size={14} />
        </button>
      </>}
    </div>
    <div hidden={hidden} className="m-start__body" onFocusCapture={keep} onInputCapture={keep} onPointerDownCapture={keep}>
      {Form ? <Form inline onCancel={close} onCreated={id => navigate('/threads/' + encodeURIComponent(id))} />
        : failed ? <div role="alert" className="m-start__failure">
          <span>{t(newThreadMessages, 'failed')}</span>
          <button type="button" className="m-btn" onClick={retry}>{t(newThreadMessages, 'retry')}</button>
          <Link to="/threads">{en ? 'View chats' : '查看已有对话'}</Link>
        </div>
        : <div className="m-start__loading" role="status">{t(newThreadMessages, 'loading')}</div>}
    </div>
  </section>;
}
