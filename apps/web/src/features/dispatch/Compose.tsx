import { useState } from 'react';
import { Button, Textarea } from '@marina/ui';
import { OFFLINE_REPLY } from '@marina/delegation-core/offline';
import { useLocale } from '../../lib/i18n/index.ts';
import { useVisitState } from '../../lib/useVisitState.ts';
import { newClientId } from '../threads/shared/format.ts';
import { deliver } from './deliver.ts';
import { HostSelect, ProjectAgent, ReviewTarget, displayAgent, displayName } from './Fields.tsx';
import { DispatchError, enqueue, type Job } from './queue.ts';
import { emptySelection, resolveChoice, selectionSnapshot, type Catalog, type Target } from './targets.ts';
import { alternatives, type DirectoryData, type Queue } from './useQueue.ts';

interface Props { targets: Target[]; data: DirectoryData; queue: Queue; temporary: boolean }

export function Compose({ targets, data, queue, temporary }: Props) {
  const en = useLocale() === 'en';
  const [targetKey, select] = useVisitState('dispatch.host', '');
  const [prompt, edit] = useVisitState('dispatch.prompt', '');
  const [selection, choose] = useVisitState('dispatch.selection', emptySelection);
  const [review, confirm] = useState<Catalog | null>(null);
  const target = targets.find(item => item.key === targetKey);
  const offline = target?.status() === 'offline';
  const info = target && data[target.key];
  const catalog = info && info !== 'error' ? info : undefined;
  const choice = offline ? selectionSnapshot(selection) : catalog ? resolveChoice(catalog, selection) : null;
  const checking = !offline && review === catalog && target && choice;
  const waiting = queue.rows?.some(job => job.target === targetKey && job.state !== 'sent');
  const others = alternatives(targets, data, targetKey);
  const disabled = queue.busy || !queue.rows;
  const save = () => queue.run(async () => {
    if (!target || !prompt.trim() || (!offline && !checking)) throw new DispatchError('invalid');
    const job: Job = { id: newClientId(), target: targetKey, at: Date.now(), revision: 0,
      choice, prompt, state: 'queued' };
    const result = await queue.box.update(rows => {
      if (target.status() !== (offline ? 'offline' : 'online')) throw new DispatchError('unavailable');
      return enqueue(rows, targets, job);
    });
    edit('');
    confirm(null);
    const ref = { id: job.id, revision: job.revision };
    if (offline) return { job: ref, message: en ? OFFLINE_REPLY.en : OFFLINE_REPLY.zh };
    if (waiting || !result.ready || !choice) {
      return { job: ref, message: en ? 'Queued after earlier tasks.' : '已排在该环境的其他任务之后。' };
    }
    const sent = await deliver(queue.box, target, job, choice);
    return { job: sent, message: en ? 'Task submitted.' : '任务已提交。' };
  });
  return <section className="m-dispatch__box" data-dispatch-create="">
    <h2>{en ? 'New task' : '新任务'}</h2>
    <fieldset disabled={disabled} onChange={queue.clearNote}>
      {checking ? <>
        <ReviewTarget target={target} choice={checking} prompt={prompt} />
        <div className="m-dispatch__actions">
          <Button type="button" variant="ghost" onClick={() => confirm(null)}>{en ? 'Edit' : '返回编辑'}</Button>
          <Button type="button" data-dispatch-send="" variant="primary" onClick={() => void save()}>
            {waiting ? (en ? 'Queue in order' : '按顺序排队') : (en ? 'Create chat and send' : '确认新建对话并发送')}
          </Button>
        </div>
      </> : <>
        <HostSelect items={targets} current={target} pick={item => {
          select(item?.key ?? ''); choose(emptySelection); confirm(null);
        }} />
        {targetKey && !target && <p role="alert">{en ? 'The selection is unavailable. Choose again.' : '原环境已不可用，请重新选择。'}</p>}
        {target && (offline ? <div className="m-dispatch__offline">
          <bdi>{displayName(target)}</bdi>
          {choice ? <>
            <p>{en ? 'Offline. Check this selection again after reconnecting.' : '该环境离线。重连后请重新核对以下选择。'}</p>
            <p dir="auto">{choice.root} · {displayAgent(choice.agent, en)}</p>
          </> : <p>{en ? 'Offline. Choose the project and agent after reconnecting. Sending needs confirmation.'
            : '该环境离线。恢复后再选项目和智能体，确认后才会发送。'}</p>}
          {!!others.length && <p>{en ? 'Available now' : '也可选择在线环境'} · {others.map(displayName).join(' / ')}</p>}
        </div> : <ProjectAgent info={info} selection={selection} choose={choose} />)}
        <label>{en ? 'Task' : '任务内容'}
          <Textarea rows={3} data-dispatch-prompt="" value={prompt} maxLength={60_000}
            placeholder={en ? 'Describe the task and the result you need' : '写下要做的事和验收标准'}
            onChange={event => edit(event.currentTarget.value)} />
        </label>
        <small>{temporary || target?.temporary ? (en ? 'This tab only. Reloading or closing it clears the queue.' : '队列仅在当前标签页保留，刷新或关闭会清空。') :
          en ? 'Use a trusted browser. Pending text stays here until submission or removal. Reconnecting does not send tasks.'
            : '请使用可信浏览器。待发内容保存在此浏览器，提交或移除后清除。重连不会自动发送。'}</small>
        {offline
          ? <Button key="queue" type="button" disabled={!prompt.trim()} data-dispatch-queue="" variant="primary"
            onClick={() => void save()}>{en ? 'Queue on this browser' : '加入本机队列'}</Button>
          : <Button key="review" type="button" disabled={!choice || !prompt.trim()} data-dispatch-check="" variant="primary"
            onClick={() => confirm(catalog ?? null)}>{en ? 'Review task' : '核对任务'}</Button>}
      </>}
    </fieldset>
  </section>;
}
