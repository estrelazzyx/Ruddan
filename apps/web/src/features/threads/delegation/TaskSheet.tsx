import { useSyncExternalStore } from 'react';
import { navigate, useLocation } from '../../../lib/router.ts';
import { Button, Sheet } from '@marina/ui';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { overlayChanged, pushEntry, subscribe } from '../../../lib/overlay-history.ts';
import { useLazyComponent } from '../../../lib/useLazyComponent.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import type { ThreadEvent, ThreadSummary } from '../../../lib/transport.ts';
import type { AssignmentOffer } from './assignment.ts';
import type { TaskTarget } from './tasks.ts';

const page = performance.timeOrigin;
const shown = () => history.state?.marinaTasks === page;
const load = () => import('./TaskPanel.tsx').then(module => module.TaskPanel);

// 前往子对话后，后退回到原任务及未提交的文字。历史标记里不存任务内容。
export function useTaskSheet(threadId: string) {
  const [, target] = useVisitState<TaskTarget | null>('target', null, 'tasks.' + threadId);
  const [, offer] = useVisitState('offer', '', 'race.' + threadId, 'thread');
  const [, draft] = useVisitState<AssignmentOffer | null>('proposal', null, 'tasks.' + threadId, 'thread');
  const [, create] = useVisitState('creating', false, 'tasks.' + threadId);
  const [, race] = useVisitState('race', false, 'tasks.' + threadId);
  const [local, setLocal] = useVisitState('taskSheet', false);
  const open = useSyncExternalStore(subscribe, shown, () => false);
  const { query, path } = useLocation();
  const linked = !!query.get('child');
  const clearLink = () => {
    const next = new URLSearchParams(query);
    next.delete('child');
    navigate(path + (next.size ? '?' + next : ''), { replace: true });
  };
  const reveal = () => {
    if (shown() || linked || local) return;
    if (pushEntry({ ...history.state, marinaTasks: page })) overlayChanged();
    else setLocal(true);
  };
  return {
    open: open || local || linked,
    show(selected?: TaskTarget, compare = false, prompt = '') {
      if (compare) offer(prompt);
      draft(null);
      target(selected ?? null);
      race(compare);
      reveal();
    },
    compose(assignment?: AssignmentOffer) {
      target(null);
      race(false);
      create(true);
      draft(assignment?.text.trim() ? assignment : null);
      reveal();
    },
    close() {
      draft(null);
      if (linked) clearLink();
      else if (shown()) history.back();
      else setLocal(false);
    },
  };
}

export function TaskSheet({ thread, events, narrow, close, inline }: { thread: ThreadSummary; events: readonly ThreadEvent[]; narrow: boolean; close: () => void; inline?: boolean }) {
  const en = useLocale() === 'en';
  const { Component, failed, retry } = useLazyComponent(load);
  const body = Component ? <Component thread={thread} events={events} inline={!!inline} /> : failed ? <div role="alert">
      <p>{en ? 'Could not open agent tasks.' : '无法加载协作任务。'}</p>
      <Button onClick={retry}>{en ? 'Retry' : '重试'}</Button>
    </div> : <p role="status">{en ? 'Loading tasks…' : '正在加载任务…'}</p>;
  if (inline) return <div className="m-task-split" data-child-panel="">{body}</div>;
  return <Sheet open historyBacked side={narrow ? 'bottom' : 'right'} title={thread.delegatedFrom ? en ? 'Assignment' : '所属任务' : en ? 'Child chats' : '子对话'}
    className="m-task-sheet" onClose={close} headerAction={
      <Button variant="ghost" size="sm" data-tasks-close="" onClick={close}>
        <Icon name="back" size={15} />{en ? 'Back to chat' : thread.delegatedFrom ? '返回子对话' : thread.sideOf ? '返回侧边聊天' : '返回主对话'}
      </Button>}>
    {body}
  </Sheet>;
}
