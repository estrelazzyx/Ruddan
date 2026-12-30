import type { JSX } from 'react';
import { Button, Sheet } from '@marina/ui';
import { useTransportSupports } from '../../../app/transport.tsx';
import { useChatEntry } from './chat-entry.ts';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale, useT } from '../../../lib/i18n/index.ts';
import { useIsNarrow } from '../shared/hooks.ts';
import { useLazyComponent } from '../../../lib/useLazyComponent.ts';
import { newThreadMessages } from './messages.ts';

const loadForm = () => import('./LiveThreadForm.tsx').then(module => module.LiveThreadForm);

export interface NewThreadSheetProps {
  query: URLSearchParams | null;
  onClose: () => void;
  onCreated: (threadId: string) => void;
}

function FormContent({ onClose, onCreated, query }: NewThreadSheetProps) {
  const t = useT();
  const { Component: Form, failed, retry } = useLazyComponent(loadForm);
  if (Form) return <Form query={query ?? undefined} onCreated={onCreated} onCancel={onClose} />;
  return <>
    <p role={failed ? 'alert' : 'status'}>{t(newThreadMessages, failed ? 'failed' : 'loading')}</p>
    <div className="m-form__actions">
      <Button onClick={onClose}>{t(newThreadMessages, 'cancel')}</Button>
      {failed && <Button variant="primary" data-retry-form onClick={retry}>
        {t(newThreadMessages, 'retry')}
      </Button>}
    </div>
  </>;
}

export function NewThreadSheet(): JSX.Element {
  const canCreate = useTransportSupports('thread.create');
  const { params, close, created } = useChatEntry();
  const open = canCreate && !!params;
  const t = useT();
  const narrow = useIsNarrow();
  const en = useLocale() === 'en';
  return (
    <Sheet historyBacked className="m-new-thread" title={<><Icon name="compose" size={17} /> {t(newThreadMessages, 'title')}</>}
      headerAction={<button type="button" className="m-icon-button" tabIndex={-1} aria-label={en ? 'Close' : '关闭'}
        onClick={close}><Icon name="close" /></button>} open={open} onClose={close} side={narrow ? 'bottom' : 'right'}>
      {open && <FormContent query={params} onCreated={created} onClose={close} />}
    </Sheet>
  );
}
