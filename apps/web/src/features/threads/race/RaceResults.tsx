import { useState } from 'react';
import { Button } from '@marina/ui';
import type { RaceLaneBlock, RaceSummary } from '@marina/contracts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransport } from '../../../app/transport.tsx';
import { AgentMark } from '../../../app/shell/Icon.tsx';
import { states } from '../delegation/states.ts';
import { useTransportCall } from '../shared/hooks.ts';
import { RaceDiff } from './RaceDiff.tsx';
import { Published, RacePublish } from './RacePublish.tsx';
import { candidateName, resultKey, selectedLane, type Selection } from './options.ts';

const blocked: Record<RaceLaneBlock, [string, string]> = {
  running: ['等所有方案结束后再选择。', 'Wait for all solutions to finish.'],
  failed: ['任务未成功，请查看子对话。', 'Check the unsuccessful child chat.'],
  unavailable: ['暂时无法读取工作树。', 'Worktree unavailable.'],
  base: ['起点已改变，无法安全对比。', 'The base has changed.'],
  changed: ['代码或分支已变，请刷新对比。', 'Changes detected. Refresh the comparison.'],
  empty: ['没有代码改动。', 'No changes.'],
  large: ['差异过大，无法在这里核对。', 'Diff too large to review here.'],
  binary: ['含二进制文件，请到工作树核对。', 'Review binary files in the worktree.'],
  checkpoint: ['请先在子对话里补存检查点。', 'Save a checkpoint in the child chat first.'],
  published: ['这组方案已选定。', 'Winner already saved.'],
};

export function RaceResults({ current, openTask, disabled, reload }: {
  current: RaceSummary; openTask: (id: string) => void; disabled: boolean; reload: () => void;
}) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const { threadId, raceId } = current;
  const [manual, request] = useState(false);
  const [selected, pick] = useState<Selection | null>(null);
  const [view, inspect] = useState('');
  const [finished, finish] = useState<RaceSummary | null>(null);
  const remote = client.kind !== 'live' || !!client.session;
  const canSave = !remote && client.supports('race.publishPlan') && client.supports('race.cancelPublish') &&
    client.supports('race.publish');
  const compare = useTransportCall('race.compare', { threadId, raceId },
    [threadId, resultKey(current)], manual || current.state !== 'running');
  const data = compare.data;
  const race = finished ?? data?.race ?? current;
  const published = race.published;
  const lanes = data?.lanes ?? [];
  const focus = lanes.find(item => item.taskId === view) ?? lanes.find(item => item.taskId === published?.taskId)
    ?? lanes.find(item => item.diff.length) ?? lanes[0];
  const choice = selectedLane(lanes, selected);
  const refresh = () => {
    pick(null);
    request(true);
    compare.reload();
    reload();
  };
  return <div className="m-race-box" data-race-id={raceId}>
    <header>
      <strong dir="auto">{race.title}</strong>
      <Button variant="secondary" size="sm" type="button" data-race-compare="" disabled={disabled || compare.refreshing}
        onClick={refresh}>{compare.refreshing ? en ? 'Comparing…' : '正在对比…' : en ? 'Refresh diff' : '刷新对比'}</Button>
    </header>
    <details>
      <summary title={race.baseRef + ' · ' + race.base}>{(en ? 'Common base · ' : '共同起点 · ') + race.baseRef.replace(/^refs\/(heads|remotes)\//, '') + ' · ' + race.base.slice(0, 8)}</summary>
      <p className="m-race-prompt" dir="auto">{race.prompt}</p>
    </details>
    {published && <Published record={published} race={race} />}
    {compare.error && <p role="alert" data-race-error="">{en ? 'Could not compare. Refresh to check the latest results.' : compare.error.message}</p>}
    <div className="m-race-choices">{race.lanes.map((lane, index) => {
      const result = lanes.find(item => item.taskId === lane.taskId);
      const label = String.fromCharCode(65 + index);
      const winner = published?.taskId === lane.taskId;
      const picked = choice?.taskId === lane.taskId;
      const savable = canSave && !published && !!result?.eligible && !!result.version && !result.blocked;
      const original = result?.blocked === 'changed' && !!result.diff.length;
      return <article key={lane.taskId} className="m-race-option" data-race-lane={lane.taskId} data-picked={winner || picked}>
        <header>
          <span className="m-race-name"><b>{label}</b><AgentMark id={lane.driverId} size={15} />{candidateName(lane, en)}</span>
          <small>{winner ? en ? 'Saved' : '已选用' : states[lane.state][en ? 1 : 0]}</small>
        </header>
        {result && !!result.diff.length && <div className="m-race-stats">
          {result.diff.length + (en ? ' files' : ' 个文件')} <b>+{result.additions}</b> <i>−{result.deletions}</i>
          {result.includesUncommitted && <small>{en ? 'Uncommitted edits' : '含未提交改动'}</small>}
        </div>}
        {lane.reason && <small dir="auto">{lane.reason}</small>}
        {result?.blocked && !published && result.blocked !== 'running' && <small>{original ? en ? 'Version changed. Original diff for reference only.' : '版本已变化。这里保留原方案，仅供查看。'
            : blocked[result.blocked][en ? 1 : 0]}</small>}
        <div className="m-task-actions">
          <button type="button" className="m-race-link" data-race-task="" onClick={() => openTask(lane.taskId)}>
            {en ? 'Child chat' : '看子对话'}</button>
          {result && (!!result.diff.length || result.eligible) && <Button type="button" size="sm" variant="secondary"
            data-race-pick="" aria-pressed={picked || (!savable && focus === result)}
            disabled={compare.refreshing || (savable && disabled)}
            onClick={() => {
              inspect(lane.taskId);
              pick(savable && result.version ? { taskId: lane.taskId, version: result.version } : null);
            }}>{savable ? picked ? en ? 'Selected' : '已选中' : (en ? 'Select ' : '选用 ') + label
              : (en ? 'View ' : '查看 ') + label}</Button>}
        </div>
      </article>;
    })}</div>
    {race.state === 'running' && <p className="m-task-hint" role="status">{en
      ? 'Check progress or approve requests in each child chat. Choose a winner once all runs finish.'
      : '可以分别查看子对话的进度、处理审批。全部结束后再选用方案。'}</p>}
    {focus && <RaceDiff lanes={lanes} current={focus} />}
    {selected && !choice && !published && !compare.loading && <p role="alert" data-race-error="">
      {en ? 'The comparison changed. Select a solution again.' : '对比结果已变化，请重新选择方案。'}</p>}
    {!published && race.state === 'finished' && !canSave && <p className="m-task-hint">
      {en ? 'Save the winning solution on the host computer.' : '请在主机本机确认保存胜出方案。'}</p>}
    {canSave && choice && !published && data && <RacePublish key={choice.version + JSON.stringify(data.remotes)}
      threadId={threadId} raceId={raceId} lane={choice} remotes={data.remotes}
      disabled={disabled || compare.refreshing || !!compare.error}
      done={result => { finish(result); pick(null); reload(); }} refresh={refresh} />}
  </div>;
}
