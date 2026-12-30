import { Button } from '@marina/ui';
import type { ThreadSummary } from '@marina/contracts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useLazyComponent } from '../../../lib/useLazyComponent.ts';
import './RaceEntry.css';

export interface RaceProps {
  thread: ThreadSummary;
  openTask: (taskId: string) => void;
  reload: () => void;
}

const load = () => import('./RaceWorkspace.tsx').then(m => m.RaceWorkspace);

function Panel(props: RaceProps) {
  const en = useLocale() === 'en';
  const {Component, failed, retry} = useLazyComponent(load);
  if (Component) return <Component {...props}/>;
  return failed
    ? <Button type="button" onClick={retry}>{en ? 'Retry loading comparisons' : '重新加载竞速'}</Button>
    : <p role="status">{en ? 'Loading…' : '正在读取…'}</p>;
}

export function RaceEntry({active, change, ...props}: RaceProps & {
  active: boolean; change: (value: boolean) => void;
}) {
  const en = useLocale() === 'en';
  return <>
    <div className="m-race-tabs" role="group" aria-label={en ? 'Child chat tools' : '子对话用途'}>
      <button type="button" aria-pressed={!active} data-race-tasks="" onClick={() => change(false)}>
        {en ? 'Delegated tasks' : '委派任务'}
      </button>
      <button type="button" aria-pressed={active} data-race-open="" data-race-entry=""
        onClick={() => change(true)}>{en ? 'Compare solutions' : '多方案竞速'}</button>
    </div>
    {active && <Panel {...props} />}
  </>;
}
