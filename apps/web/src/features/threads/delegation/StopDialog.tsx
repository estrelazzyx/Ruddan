import { Button, Dialog } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { DelegationLink, DelegationTask, ThreadSummary } from '../../../lib/transport.ts';
import { StopFamily } from './StopFamily.tsx';
import './TaskPanel.css';

type Props = {
  thread: ThreadSummary; tasks: DelegationTask[]; links: DelegationLink[]; close: () => void; reload: () => void;
};

/** 默认焦点留在取消。用户选择核对后，才会读取配对主机。 */
export function StopDialog({ thread, tasks, links, close, reload }: Props) {
  const en = useLocale() === 'en';
  const cancel = <Button type="button" variant="ghost" size="sm" data-stop-cancel="" onClick={close}>
    {en ? 'Cancel' : '取消'}
  </Button>;
  return <Dialog open onClose={close} title={en ? 'Where to stop' : '选择停止范围'} headerAction={cancel}>
    <div className="m-tasks" data-stop-scope="">
      <StopFamily context={{ threadId: thread.id, stale: false, reload, canCreate: false }}
        thread={thread} tasks={tasks} links={links} close={close} />
    </div>
  </Dialog>;
}
