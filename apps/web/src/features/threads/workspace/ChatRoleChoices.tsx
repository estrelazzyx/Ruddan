import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link } from '../../../lib/router.ts';
import type { RoleProps } from './ChatRoles.tsx';
import './ChatRoles.css';

export function ChatRoleChoices({role, parent, openChildren, openSide, show, names}: RoleProps & {
  show: (visible: boolean) => void; names: Record<RoleProps['role'], string>;
}) {
  const en = useLocale() === 'en';
  const choices = [
    { id: 'main', icon: 'chat', action: undefined,
      purpose: en ? 'Lead the work' : '定方向',
      note: en ? 'Plan, write code and decide which results to use.'
        : '在这里定方案、写代码，检查子任务的结果，决定采纳哪些改动。' },
    { id: 'child', icon: 'subtask', action: openChildren,
      purpose: en ? 'Delegate' : '派任务',
      note: en ? 'Let another agent fix tests in parallel. Track, stop or retry the task. Results go to the main chat.'
        : '让另一个智能体并行修测试，可用独立工作树。随时看进度、停止或重试。结果自动回到主对话。' },
    { id: 'side', icon: 'asideChat', action: openSide,
      purpose: en ? 'Ask separately' : '单独问',
      note: en ? 'Ask about an error. Files are shared, history and permissions are separate. Quote replies to bring them back.'
        : '比如问报错原因。共用项目文件，记录和权限独立。只有主动引用，回复才会带回主对话。' },
  ] as const;
  return <>
      {choices.map(({id, icon, action, purpose, note}) => {
        const content = <>
          <Icon name={icon} size={18} />
          <span><strong>{names[id]}</strong><b>{purpose}</b></span>
          <small>{note}</small>
          {role === id ? <em>{en ? 'Here' : '当前'}</em> : action || (id === 'main' && parent) ? <Icon name="right" size={15} /> : null}
        </>;
        return id === 'main' && parent
          ? <Link to={parent} key={id} data-role-choice={id} onClick={() => show(false)}>{content}</Link>
          : action && role !== id ? <button key={id} type="button" data-role-choice={id} onClick={() => { show(false); action(); }}>{content}</button>
          : <div key={id} data-role-choice={id} aria-current={role === id || undefined}>{content}</div>;
      })}
  </>;
}
