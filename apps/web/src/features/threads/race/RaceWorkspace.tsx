import { useEffect } from 'react';
import { Button } from '@marina/ui';
import type { RaceBlock, RaceSummary } from '@marina/contracts';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { useDebouncedCallback, useTransportCall, useTransportEvents } from '../shared/hooks.ts';
import { RaceForm } from './RaceForm.tsx';
import type { RaceProps } from './RaceEntry.tsx';
import { RaceResults } from './RaceResults.tsx';
import './RaceWorkspace.css';

const hints: Record<RaceBlock, [string, string]> = {
  project: ['请打开有提交记录的 Git 仓库根目录。', 'Open the root of a Git repository with at least one commit.'],
  managed: ['请从普通项目的主对话发起竞速。', 'Start from a regular parent chat.'],
  archived: ['对话已归档，恢复后可发起竞速。', 'Restore this archived chat first.'],
  capacity: ['至少需要两个空闲的子任务名额。', 'At least two available task slots are required.'],
  workspace: ['工作树不可用，请先检查项目目录。', 'Check the project directory and worktree first.'],
  active: ['这一组结束后可再发起竞速。', 'You can start another comparison when this run ends.'],
};

export function RaceWorkspace({ thread, openTask, reload }: RaceProps) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const online = useTransportStatus() === 'online';
  const threadId = thread.id;
  const scope = 'race.' + threadId;
  const [offer, consume] = useVisitState('offer', '', scope, 'thread');
  const [draft, edit] = useVisitState('new', false, scope, 'thread');
  const [selected, choose] = useVisitState<string | null>('selected', null, scope, 'thread');
  const list = useTransportCall('race.list', { threadId }, [threadId]);
  const refresh = useDebouncedCallback(list.reload, 240);
  const runs = list.data?.races;
  const current = runs?.find(run => run.raceId === selected) ?? runs?.[0];
  const canStart = client.supports('race.create');
  const creating = canStart && (draft || !!offer || !runs?.length);
  const locked = list.data?.blocked;
  const reason = locked && hints[locked][en ? 1 : 0];
  const disabled = !online || !!list.error || list.refreshing;
  const update = () => { list.reload(); reload(); };
  const created = (run: RaceSummary) => { choose(run.raceId); edit(false); };
  useEffect(() => {
    if (!selected && current) choose(current.raceId);
    if (offer && !draft) edit(true);
  }, [selected, current, offer, draft, choose, edit]);
  useTransportEvents(event => {
    if (event.type === 'thread.changed' && (event.threadId === threadId ||
      current?.lanes.some(lane => lane.childThreadId === event.threadId))) refresh();
    if (event.type === 'thread.event' && event.threadId === threadId &&
      (event.payload.type === 'notice' || event.payload.type === 'background.started' ||
       event.payload.type === 'background.ended')) refresh();
  });

  return <section className="m-race" data-race-workspace="" aria-label={en ? 'Compare solutions' : '多方案竞速'}>
    {(creating || !current || list.error) && <div className="m-task-actions">
      <span className="m-task-hint" dir="auto">{(en ? 'Parent · ' : '主对话 · ') + thread.title}</span>
      <Button type="button" size="sm" variant="ghost" data-race-refresh="" disabled={!online || list.refreshing}
        onClick={update}>{en ? 'Refresh' : '刷新'}</Button>
    </div>}
    {(!online || list.error) && <p role="alert" data-race-error="">{en
      ? 'Latest status unavailable. Reconnect and refresh before making changes.'
      : '暂时无法核实最新进度，请恢复连接后刷新。'}</p>}
    {list.loading && <p role="status">{en ? 'Checking runs…' : '正在读取竞速…'}</p>}
    {runs && <>
      {creating ? <RaceForm thread={thread} disabled={disabled} created={created} reload={update}
        blocked={reason || undefined} cancel={current ? () => { consume(''); edit(false); } : undefined} /> : <>
        <div className="m-race-runs">
          {current && runs.length === 1 && <small dir="auto">{(en ? 'Parent · ' : '主对话 · ') + thread.title}</small>}
          {current && runs.length > 1 && <select data-race-select="" value={current.raceId} onChange={e => choose(e.target.value)}
            aria-label={en ? 'Comparison history' : '竞速记录'}>
            {runs.map(run => <option key={run.raceId} value={run.raceId}>
              {run.title} · {new Date(run.createdAt).toLocaleString(en ? 'en' : 'zh-CN')}
            </option>)}
          </select>}
          {canStart && <Button type="button" size="sm" variant="secondary" data-race-new=""
            disabled={!!locked || disabled} onClick={() => edit(true)}>{en ? 'New run' : '新建竞速'}</Button>}
        </div>
        {reason && <small>{reason}</small>}
        {!current ? <p className="m-task-hint">{en ? 'No comparisons yet. This device can view results.' :
          '暂无竞速记录。这台设备可查看方案和差异。'}</p> :
          <RaceResults key={current.raceId} current={current} openTask={id => { reload(); openTask(id); }}
            disabled={disabled} reload={update}/>}
      </>}
    </>}
  </section>;
}
