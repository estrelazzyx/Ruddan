import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Dialog } from '@marina/ui';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useLazyComponent } from '../../../lib/useLazyComponent.ts';
import type { ComponentProps } from 'react';

const load = () => import('./ChatRoleChoices.tsx').then(mod => mod.ChatRoleChoices);
function Choices(props: ComponentProps<typeof import('./ChatRoleChoices.tsx').ChatRoleChoices>) {
  const { Component, failed, retry } = useLazyComponent(load);
  const en = useLocale() === 'en';
  if (Component) return <Component {...props}/>;
  return failed ? <Button onClick={retry}>{en ? 'Retry' : '重新加载'}</Button>
    : <p role="status">{en ? 'Loading…' : '正在加载…'}</p>;
}


export type RoleProps = {
  role: 'main' | 'child' | 'side';
  parent?: string;
  openChildren?: () => void;
  openSide?: () => void;
};

// 区分对话归属和面板位置。子任务和临时提问都能在右边打开，但只有前者跟踪进度和交付。
export function ChatRoles(props: RoleProps) {
  const { role } = props;
  const en = useLocale() === 'en';
  const [open, show] = useState(false);
  const title = en ? 'Which chat fits?' : '该用哪种对话？';
  const names = en
    ? { main: 'Main chat', child: 'Child chat', side: 'Side chat' }
    : { main: '主对话', child: '子对话', side: '侧边聊天' };
  return <>
    <button type="button" className="m-chat-role" data-chat-role={role} title={title} aria-label={names[role] + ' · ' + title}
      aria-expanded={open} aria-haspopup="dialog" onClick={() => show(true)}>
      <span className="m-thread-main-label" data-main-label="" data-child={role !== 'main'}>{names[role]}<Icon name="down" size={11} /></span>
    </button>
    {open && createPortal(<Dialog open onClose={() => show(false)} title={title} className="m-role-dialog"
      headerAction={<Button size="sm" variant="ghost" aria-label={en ? 'Close' : '关闭'} onClick={() => show(false)}><Icon name="close" /></Button>}>
      <Choices {...props} names={names} show={show} />
    </Dialog>, document.body)}
  </>;
}
