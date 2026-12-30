import { Button } from '@marina/ui';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { navigate, useLocation } from '../../../lib/router.ts';
import type { DelegationTask } from '../../../lib/transport.ts';
import { driverName } from '../models/choice.ts';
import { states } from './states.ts';
import './TaskReader.css';

export type ChildWithChat = DelegationTask & { childThreadId: string };

type Props = {
  task: DelegationTask;
  siblings: ChildWithChat[];
  all: () => void;
  refresh: () => void;
  stale: boolean;
};

export function TaskReaderBar({ task, siblings, all, refresh, stale }: Props) {
  const en = useLocale() === 'en';
  const { path, query } = useLocation();
  const switchChild = (id: string) => {
    const sibling = siblings.find(t => t.childThreadId === id);
    if (!sibling || !id || sibling.parentThreadId !== task.parentThreadId) return;
    const params = new URLSearchParams(query);
    params.set('child', id);
    navigate(path + '?' + params);
  };
  const refreshText = en ? 'Refresh tasks' : '刷新任务';
  return <div className="m-task-reader__bar">
    <Button type="button" variant="ghost" size="sm" data-task-overview="" onClick={all}>
      <Icon name="back" size={14}/>{en ? 'All tasks' : '全部任务'}
    </Button>
    {siblings.length > 1 &&
      <select className="m-select" aria-label={en ? 'Switch child chat' : '切换子对话'} data-child-switch=""
        value={task.childThreadId ?? ''} onChange={e => switchChild(e.currentTarget.value)}>
        {siblings.map(t => <option key={t.taskId} value={t.childThreadId}>
          {t.taskNumber ? '#' + t.taskNumber + ' · ' : ''}{t.title} · {driverName(t.driverId, en)} · {t.waitingForCheckpoint ? (en ? 'Save pending' : '待补存') : states[t.state][en ? 1 : 0]}
        </option>)}
      </select>}
    <button className="m-icon-button" type="button" data-task-refresh="" title={refreshText}
      aria-label={refreshText} disabled={stale} onClick={refresh}>
      <Icon name="reload" size={15}/>
    </button>
  </div>;
}
