import { useEffect, useState } from 'react';
import { Button } from '@marina/ui';
import { useLocale } from '../../lib/i18n/index.ts';
import { inEnvironment, Link } from '../../lib/router.ts';
import { deliver, verifyChoice } from './deliver.ts';
import { HostSelect, ProjectAgent, ReviewTarget, displayAgent, displayName } from './Fields.tsx';
import { discard, firstFor, reroute, type Job } from './queue.ts';
import { emptySelection, resolveChoice, type Target } from './targets.ts';
import { alternatives, type DirectoryData, type Queue } from './useQueue.ts';

interface Props {
  job: Job; targets: Target[]; queue: Queue; data: DirectoryData; actor: string;
}

export function QueueItem({ job, targets, queue, data, actor }: Props) {
  const en = useLocale() === 'en';
  const [panel, open] = useState<'send' | 'move' | 'delete' | null>(null);
  const [next, pick] = useState('');
  const [selection, choose] = useState(emptySelection);
  const source = targets.find(t => t.key === job.target);
  const online = source?.status() === 'online';
  const waiting = job.state === 'queued';
  const locked = job.state === 'locked';
  const pending = job.state !== 'sent';
  const first = firstFor(queue.rows ?? [], job);
  const options = alternatives(targets, data, job.target);
  const moving = panel === 'move';
  const target = moving ? options.find(t => t.key === next) : source;
  const info = target && data[target.key];
  const choice = locked ? job.choice : info && info !== 'error' && resolveChoice(info, selection);
  useEffect(() => {
    if ((panel === 'send' && !online) || (panel === 'move' && !source)) open(null);
    if (moving && next && !target) { pick(''); choose(emptySelection); }
  }, [panel, online, source, moving, next, target]);
  const review = (move: boolean) => {
    pick('');
    queue.clearNote();
    choose(!move && job.choice ? job.choice : emptySelection);
    open(move ? 'move' : 'send');
  };
  const link = source && job.threadId && inEnvironment('/threads/' + encodeURIComponent(job.threadId), source.primary ? null : source.id);

  const status = !source ? (en ? 'Original pairing unavailable' : '原配对已不可用') :
    !pending ? (en ? 'Submitted' : '已提交') :
    locked ? (en ? 'Check receipt' : '待核实回执') :
    !online ? (en ? 'Queued offline' : '离线排队中') :
    !first ? (en ? 'Waiting in line' : '等待前项处理') : (en ? 'Ready for review' : '待确认发送');
  const submit = () => {
    if (!choice || !target || !source) return;
    void queue.run(async () => {
      if (moving) {
        const fresh = await verifyChoice(target, choice);
        const { id, revision } = await queue.box.update(rows => reroute(rows, targets, job, target.key, fresh, actor));
        return { job: { id, revision }, message: en ? 'Reassigned. Review before sending.' : '已改派，原环境不再排队。请核对后发送。' };
      }
      const sent = await deliver(queue.box, target, job, choice);
      return { job: sent, message: en ? 'Task submitted.' : '任务已提交。' };
    });
  };
  const remove = () => queue.run(async () => {
    await queue.box.update(rows => discard(rows, job));
    return en ? 'Removed from this browser.' : '已从此浏览器移除。';
  });
  return <article className="m-dispatch__box" data-dispatch-item={job.state} data-environment={source?.id} data-attention={!source || locked || !online ? '' : undefined}>
    <header><strong>{status}</strong><small>{new Date(job.at).toLocaleString(en ? 'en' : 'zh-CN')}</small></header>
    {source && <bdi>{displayName(source)}</bdi>}
    {source && !panel && job.choice && <small dir="auto" data-dispatch-saved="">
      {job.choice.root} · {displayAgent(job.choice.agent, en)}
    </small>}
    {source && pending && <p className="m-dispatch__text" dir="auto">{job.prompt}</p>}
    {job.temporary && <small>{en ? 'This tab only. Reloading clears this entry.' : '仅保留在此标签页，刷新后清空。'}</small>}
    {source && locked && <small>{en ? 'Check the original chat before retrying. Only the same destination and request IDs can be used.'
      : '请先核实原对话。重试将沿用原环境和请求编号，不能改派。'}</small>}
    {link && online && <Link className="m-action-link" data-dispatch-chat="" to={link}>{en ? 'Open chat' : '打开对话'}</Link>}
    <fieldset disabled={queue.busy}>
      {!panel && <>
        {source && waiting && !online && <small data-dispatch-alternatives="">
          {options.length ? (en ? 'Available now' : '可改派到') + ' · ' + options.map(displayName).join(' / ') :
            en ? 'No other online environment with an eligible project.' : '暂时没有已就绪的其他环境。'}
        </small>}
        <div className="m-dispatch__actions">
          {pending && online && first && <Button type="button" variant="secondary" data-dispatch-resume="" onClick={() => review(false)}>
            {locked ? (en ? 'Review retry' : '核对重试') : (en ? 'Review & send' : '核对并发送')}
          </Button>}
          {source && waiting && options.length > 0 && <Button type="button" data-dispatch-move="" variant="secondary"
            onClick={() => review(true)}>{en ? 'Reassign' : '改派'}</Button>}
          <Button type="button" variant="ghost" data-dispatch-remove="" onClick={() => open('delete')}>
            {waiting ? (en ? 'Cancel task' : '取消排队') : (en ? 'Remove record' : '清除记录')}
          </Button>
        </div>
      </>}
      {panel === 'delete' && <>
        <p>{waiting ? (en ? 'Cancel this queued task and remove the text?' : '取消排队并移除本机保存的内容？') :
          en ? 'Remove this record? This will not stop a task that already reached its host.' : '清除本机记录？已经送达的任务不会因此停止。'}</p>
        <div className="m-dispatch__actions">
          <Button type="button" variant="ghost" onClick={() => open(null)}>{en ? 'Keep' : '保留'}</Button>
          <Button type="button" variant="danger" data-dispatch-delete="" onClick={() => void remove()}>{en ? 'Remove' : '确认移除'}</Button>
        </div>
      </>}
      {(moving || panel === 'send') && <>
        {moving && source && <>
          <small>{en ? 'Choose the new host, project and agent. Reassigning does not send the task.'
            : '重新选择环境、项目和智能体。改派只移动本机队列中的任务。'}</small>
          <HostSelect items={options} current={target} pick={t => { pick(t?.key ?? ''); choose(emptySelection); }} />
        </>}
        {source && target?.status() === 'online' && <>
          {moving && job.temporary && !target.temporary && <small>{en ? 'Reassigning will save this task in this browser.'
            : '改派后，这项任务会保存在当前浏览器。'}</small>}
          {moving && target.temporary && <small>{en ? 'This target keeps the queue in this tab only. Reloading clears it.'
            : '该连接是临时的。改派后仅保留在此标签页，刷新后清空。'}</small>}
          {!locked && <ProjectAgent info={info} selection={selection} choose={choose} showPath={!choice} />}
          {choice && <ReviewTarget target={target} choice={choice} />}
        </>}
        <div className="m-dispatch__actions">
          <Button type="button" variant="ghost" onClick={() => open(null)}>{en ? 'Back' : '返回'}</Button>
          <Button type="button" variant="primary" data-dispatch-confirm={moving ? 'move' : 'send'} onClick={submit}
            disabled={!source || !choice || target?.status() !== 'online' || (!moving && !first)}>
            {moving ? (en ? 'Confirm reassignment' : '确认改派') : locked ? (en ? 'Retry original' : '按原编号重试') :
              en ? 'Create chat and send' : '确认新建对话并发送'}
          </Button>
        </div>
      </>}
    </fieldset>
  </article>;
}
