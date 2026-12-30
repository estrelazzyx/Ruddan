import { useEffect, useRef, useState } from 'react';
import { Button } from '@marina/ui';
import type { RaceComparison, RacePublication, RacePublishPlan, RaceSummary } from '@marina/contracts';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { toTransportError } from '../shared/hooks.ts';
import { candidateName } from './options.ts';

export function Published({ record, race }: { record: RacePublication; race: RaceSummary }) {
  const en = useLocale() === 'en';
  const lane = race.lanes.find(entry => entry.taskId === record.taskId);
  return <section className="m-race-review" data-race-published="" role="status">
    <strong>{en ? 'Saved on a new local branch' : '已保存到本机新分支'}</strong>
    {lane && <span>{candidateName(lane, en)}</span>}
    <code dir="ltr">{record.branch}</code><code dir="ltr">{record.head}</code>
    {record.remote && (record.remoteState === 'sent'
      ? <p>{(en ? 'Pushed to ' : '已推送到 ') + record.remote}</p>
      : <p className="m-task-warning">{en ? 'Push not confirmed. Check ' + record.remote + ' before another push.'
        : '无法确认推送结果，请在再次操作前核对远端 ' + record.remote + '。'}</p>)}
    <small>{en ? 'Your current branch and workspace are unchanged.' : '当前分支和工作目录保持原样。'}</small>
  </section>;
}

type Props = {
  threadId: string; raceId: string; lane: RaceComparison; remotes: string[];
  disabled: boolean; done: (value: RaceSummary) => void; refresh: () => void;
};
export function RacePublish({ threadId, raceId, lane, remotes, disabled, done, refresh }: Props) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const online = useTransportStatus() === 'online';
  const [remote, choose] = useState('');
  const [plan, preview] = useState<RacePublishPlan | null>(null);
  const [busy, lock] = useState(false);
  const [error, report] = useState('');
  const [uncertain, pending] = useState(false);
  const inFlight = useRef(false);
  const live = useRef(false);
  const current = useRef<string | null>(null);
  const ref = { threadId, raceId };
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      const ticket = current.current;
      current.current = null;
      if (ticket) void client.call('race.cancelPublish', { threadId, raceId, ticket }).catch(() => {});
    };
  }, [client, threadId, raceId]);
  useEffect(() => {
    if (!plan) return;
    const timer = setTimeout(() => {
      if (current.current !== plan.ticket) return;
      current.current = null;
      preview(null);
      report(en ? 'Confirmation expired. Review again.' : '确认已过期，请重新核对。');
    }, Math.max(0, plan.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [plan, en]);
  const run = async (action: 'plan' | 'cancel' | 'confirm') => {
    if (inFlight.current || !live.current || ((!online || disabled || uncertain) && action !== 'cancel')) return;
    if (!lane.eligible || !lane.version || lane.blocked) return;
    inFlight.current = true;
    lock(true);
    report('');
    try {
      if (action === 'plan') {
        if (plan || (remote && !remotes.includes(remote))) return;
        const item = await client.call('race.publishPlan', { ...ref, taskId: lane.taskId,
          expectedVersion: lane.version, ...(remote ? {remote} : {}) });
        if (!live.current || (item.remote ?? '') !== remote) {
          void client.call('race.cancelPublish', { ...ref, ticket: item.ticket }).catch(() => {});
          if (live.current) report(en ? 'Destination changed. Compare again.' : '目标已更改，请重新对比。');
          return;
        }
        current.current = item.ticket;
        preview(item);
        return;
      }
      if (!plan || plan.ticket !== current.current) return;
      current.current = null;
      if (action === 'cancel') {
        preview(null);
        await client.call('race.cancelPublish', { ...ref, ticket: plan.ticket });
      } else {
        const result = await client.call('race.publish', { ...ref, ticket: plan.ticket });
        if (live.current) done(result.race);
      }
    } catch (cause) {
      if (!live.current) return;
      preview(null);
      const issue = toTransportError(cause);
      const unknown = action === 'confirm' && (issue.code === 'outcome_unknown' || client.connectionState !== 'online');
      pending(unknown || issue.code === 'conflict');
      report(unknown ? en ? 'No receipt. Refresh and check your branches before proceeding.' : '未收到发布回执，请刷新并核对分支，系统不会自动重试。'
        : action === 'cancel' ? (en ? 'Confirmation dismissed. The host ticket will expire.' : '已取消本次确认，主机票据将自动失效。')
        : en ? 'Could not confirm this version. Compare again. (' + issue.code + ')' : issue.message);
    } finally {
      inFlight.current = false;
      if (live.current) lock(false);
    }
  };
  return <section className="m-race-box m-race-publish" data-race-winner={lane.taskId}>
    <h3>{en ? 'Selected solution' : '选用方案'} · {candidateName(lane, en)}</h3>
    {plan ? <div className="m-race-review" data-race-preview="">
      <strong>{en ? 'New branch' : '新建分支'}</strong><code dir="ltr">{plan.branch}</code>
      <small>{plan.includesUncommitted ? (en ? 'Includes uncommitted changes' : '包含尚未提交的改动') :
        (en ? 'Committed changes' : '已提交的改动')}</small>
      {plan.sourceHead !== plan.head && <><small>{en ? 'Original head' : '候选原提交'}</small><code>{plan.sourceHead}</code></>}
      <small>{en ? 'Commit to save' : '保存的提交'}</small><code>{plan.head}</code>
      {plan.remote ? <>
        <strong>{(en ? 'Push to ' : '同时推送到 ') + plan.remote}</strong><code dir="ltr">{plan.destination}</code>
      </> : <strong>{en ? 'Only on this computer' : '仅保存到本机'}</strong>}
      {!!plan.hooks.length && <><span>{en ? 'Git hooks that may run' : '可能执行的 Git 钩子'}</span>
        {plan.hooks.map(hook => <code key={hook}>{hook}</code>)}</>}
      <small>{en ? 'Confirm by ' : '请在此时间前确认 '}{new Date(plan.expiresAt).toLocaleTimeString(en ? 'en' : 'zh-CN')}</small>
      <div className="m-task-actions">
        <Button type="button" variant="secondary" disabled={busy} data-race-cancel="" onClick={() => void run('cancel')}>
          {en ? 'Cancel' : '取消'}</Button>
        <Button type="button" data-race-publish="" data-race-confirm="" disabled={busy || disabled || !online}
          onClick={() => void run('confirm')}>
          {busy ? en ? 'Saving…' : '正在保存…' : plan.remote ? en ? 'Save and push' : '确认保存并推送'
            : en ? 'Save local branch' : '确认保存到本机'}</Button>
      </div>
    </div> : <>
      <label>{en ? 'Destination' : '保存位置'}
        <select data-race-remote="" value={remote} disabled={disabled || busy || uncertain} onChange={e => choose(e.target.value)}>
          <option value="">{en ? 'New local branch only' : '仅本机新分支'}</option>
          {remotes.map(key => <option key={key} value={key}>{(en ? 'Also push to ' : '同时推送到 ') + key}</option>)}
        </select>
      </label>
      <p className="m-task-hint">{en ? 'Keeps your current branch and files untouched. Run project tests before merging.'
        : '保留当前分支和文件。这里只核对改动快照，合并前请另行验证项目。'}</p>
      {uncertain ? <Button type="button" variant="secondary" disabled={disabled} onClick={refresh}>
        {en ? 'Recheck results' : '重新核对结果'}</Button> :
        <Button type="button" data-race-plan="" disabled={disabled || busy || !online} onClick={() => void run('plan')}>
          {busy ? en ? 'Checking…' : '正在核对…' : en ? 'Review branch and destination' : '核对分支与保存位置'}</Button>}
    </>}
    {error && <p role="alert" data-race-error="">{error}</p>}
  </section>;
}
