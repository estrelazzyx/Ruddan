import { useRef, useState } from 'react';
import { Button, useToast } from '@marina/ui';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { DelegationLink, DelegationTask, ThreadSummary } from '../../../lib/transport.ts';
import type { Target } from '../../dispatch/targets.ts';
import { useLinkedHosts } from './LinkedComposer.tsx';
import { prepareStops, stopFamily, type ReviewedStop } from './family-stop.ts';
import { canReceive } from './linked.ts';
import { actions } from './tasks.ts';
import { useTaskCommand, type Context } from './useTaskCommand.ts';

type Props = {
  context: Context; thread: ThreadSummary; tasks: DelegationTask[]; links?: DelegationLink[]; close?: () => void;
};

export function StopFamily({ context, thread, tasks, links, close }: Props) {
  const hosts = useLinkedHosts();
  const status = useTransportStatus();
  const active = tasks.filter(t => !t.waitingForCheckpoint && actions(t.state, !!t.childThreadId).includes('stop'));
  const remote = links?.filter(link => link.state === 'unverified') ?? [];
  if (active.length < 2 && !remote.length) return null;
  const addresses = remote.map(link => {
    const host = hosts.find(h => h.id === link.environmentId);
    return [link.id, link.targetThreadId, link.environmentId, host?.key, host && canReceive(host)];
  });
  // 范围、授权或连接改变即丢弃本次确认。断线后再恢复也不能重新使用。
  const key = JSON.stringify([context.threadId, status, active.map(t => [t.taskId, t.attempts.at(-1)?.id]), addresses]);
  return <ConfirmStop key={key} context={context} thread={thread} tasks={active} links={remote} hosts={hosts} close={close} />;
}

function ConfirmStop({ context, thread, tasks, links, hosts, close }: Props & { links: DelegationLink[]; hosts: Target[] }) {
  const en = useLocale() === 'en';
  const source = useTransport();
  const { toast } = useToast();
  const command = useTaskCommand(context, 'family');
  // 只看本机范围不会发命令。刷新中仍可展开，最终确认受服务端最新列表约束。
  const previewDisabled = links.length ? command.disabled : command.busy || source.connectionState !== 'online';
  const [review, show] = useState<'checking' | ReviewedStop[]>();
  const visit = useRef(0);
  const prepare = async () => {
    const id = ++visit.current;
    if (!links.length) { show([]); return; }
    show('checking');
    const plan = await prepareStops(source, context.threadId, links, hosts);
    if (id === visit.current) show(plan);
  };
  const cancel = () => { ++visit.current; show(undefined); };
  const stop = async (plan: ReviewedStop[]) => {
    const count = await stopFamily(source, context.threadId, plan, () => command.run({ method: 'thread.stop', params: {} }));
    if (count !== undefined && plan.length) {
      toast({
        title: en ? `Stop requests acknowledged by paired hosts: ${count}/${plan.length}`
          : `配对环境已接收 ${count}/${plan.length} 项停止请求`,
        description: en ? 'Check the destination before confirming the outcome.' : '请在跨环境委派中核对实际退出状态。',
      });
    }
    if (count !== undefined) close?.();
    cancel();
  };
  const origin = <p className="m-task-hint" data-stop-source="">
    {en ? 'Source' : '来源'} · <bdi>{thread.environmentName}</bdi> · <bdi>{thread.title}</bdi>
  </p>;
  return <div>
    {!review ? <div className={close ? 'm-stop-scope' : undefined}>
      {close && <>
        {origin}
        <p>{en ? 'Stopping here interrupts the chat and its local subtasks. Paired tasks keep running until stopped on their hosts.'
          : '仅停止来源会中断此对话和同环境的子任务。跨环境任务只在来源登记请求，目标可能仍在运行。'}</p>
        <Button type="button" variant="danger" disabled={command.disabled} data-stop-source-only=""
          onClick={() => void stop([])}>{en ? 'Stop on source only' : '仅停止来源'}</Button>
      </>}
      <Button variant={close ? 'secondary' : 'ghost'} type="button" size="sm" data-task-stop-family=""
        disabled={previewDisabled} onClick={() => void prepare()}>
        {close ? (en ? `Review paired tasks (${links.length})…` : `核对其他环境的任务（${links.length}）…`)
          : (en ? 'Stop chat and subtasks…' : '停止此对话及子任务…')}
      </Button>
    </div> : <div className="m-stop-family">
      <strong>{en ? 'Stop this chat and its subtasks?' : '停止此对话及其子任务？'}</strong>
      {!!links.length && origin}
      <p>{en ? 'Interrupt this chat and stop its local subtasks, including nested tasks.'
        : '中断此对话，并停止同一环境内的子任务及其下级任务。'}</p>
      {!!tasks.length && <ul>{tasks.map(t => <li key={t.taskId} dir="auto">{t.title}</li>)}</ul>}
      {!!links.length && <div className="m-task-warning" data-link-stop-warning="">
        {review === 'checking' ? <p role="status">
          {en ? 'Checking paired hosts…' : '正在核对配对环境…'}
        </p> : <>
          {!!review.length && <>
            <p>{en ? 'Also stop the first attempt of each task below.' : '同时停止以下跨环境任务的第 1 次尝试。'}</p>
            <ul>{review.map(({ link, target, title }) => <li key={link.id} data-link-stop-preview={link.id}>
              <bdi>{title}</bdi> · #{link.id.slice(0, 8)}<br />
              <small><bdi>{target.name}</bdi> · <bdi>{target.address}</bdi></small>
            </li>)}</ul>
          </>}
          {reviewsMissing(links.length - review.length, en)}
        </>}
      </div>}
      <small>{en ? 'Unverified tasks still require a manual check.' : '无法确认退出的任务仍需人工核实。'}</small>
      <div className="m-task-actions">
        <Button type="button" variant="ghost" size="sm" data-task-keep-family="" disabled={command.busy}
          onClick={cancel}>{close ? (en ? 'Back' : '返回') : (en ? 'Cancel' : '取消')}</Button>
        <Button type="button" variant="danger" size="sm" data-task-confirm-family=""
          disabled={command.disabled || review === 'checking'} onClick={() => Array.isArray(review) && void stop(review)}>
          {Array.isArray(review) && review.length ? (en ? 'Stop on both sides' : '确认同时停止') : (en ? 'Confirm stop' : '确认停止')}
        </Button>
      </div>
      {review === 'checking' && <Button type="button" variant="ghost" size="sm" onClick={() => { ++visit.current; show([]); }}>
        {en ? 'Skip remote checks' : '跳过远程核对'}
      </Button>}
    </div>}
    {command.error && <p role="alert">{command.error}</p>}
  </div>;
}

function reviewsMissing(count: number, en: boolean) {
  return count > 0 && <p data-link-stop-manual="">{en
    ? `${count} remote task(s) need a manual check. Only the source will record a request. Reconnecting won't send it.`
    : `${count} 项跨环境任务仅在来源登记，需手动核对。重连不会自动发送停止请求。`}</p>;
}
