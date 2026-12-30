import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@marina/ui';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { DetailEnvironment, Link } from '../../../lib/router.ts';
import type { DelegationLink, LinkLookup } from '../../../lib/transport.ts';
import type { Target } from '../../dispatch/targets.ts';
import { newClientId } from '../shared/format.ts';
import { activeLink, canReceive, canStop, receipt } from './linked.ts';
import { useLinkedHosts } from './LinkedComposer.tsx';
import { states } from './tasks.ts';
import type { Context } from './useTaskCommand.ts';

type Props = { context: Context; links: DelegationLink[]; selected?: string };

export function LinkedTasks({ context, links, selected }: Props) {
  const en = useLocale() === 'en';
  const source = useTransport();
  const online = useTransportStatus() === 'online';
  const hosts = useLinkedHosts();
  const current = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!selected) return;
    current.current?.focus({ preventScroll: true });
    current.current?.scrollIntoView({ block: 'center', behavior: 'instant' });
  }, [selected]);
  if (!source.supports('delegation.link') || !links.length) return null;
  return <section className="m-tasks__group">
    <h3>{en ? 'Paired environments' : '跨环境委派'} · {links.length}</h3>
    {links.map(link => {
      const destination = hosts.find(h => h.id === link.environmentId);
      const target = online && destination && canReceive(destination) ? destination : undefined;
      // 权限缩减、离线、重新配对或另一端改变状态，都使刚才的核对失效。
      return <LinkedTask key={JSON.stringify([link.id, link.state, target?.key, online])} context={context}
        article={link.id === selected ? current : undefined} link={link} target={target} online={online} name={destination && destination.name + ' · ' + destination.address} />;
    })}
  </section>;
}

type Row = { article?: React.RefObject<HTMLElement | null>; context: Context; link: DelegationLink; target?: Target; name?: string; online: boolean };
type Operation = 'check' | 'request' | 'stop' | 'withdraw' | 'confirm';
const names = {
  unverified: ['待核对', 'Needs review'], stopRequested: ['停止待核实', 'Stop not yet verified'],
  withdrawn: ['未送达，已撤回', 'Withdrawn before delivery'], ...states,
};

function LinkedTask({ article, context, link, target, online, name }: Row) {
  const source = useTransport();
  const en = useLocale() === 'en';
  const [info, setInfo] = useState<LinkLookup>();
  const [error, fail] = useState(false);
  const [busy, setBusy] = useState(false);
  const [changed, markChanged] = useState(false);
  const [review, confirm] = useState<'stop' | 'withdraw'>();
  const pending = activeLink(link);
  const disabled = busy || !online || context.stale;
  const lock = useRef(false);
  const accept = info && receipt(info);
  const task = info?.state === 'found' ? info.task : undefined;
  const original = task?.attempts[0];
  const newer = task && task.attempts.length > 1;
  const base = { id: link.id, threadId: context.threadId };
  // 只使人工核对的快照失效，不订阅消息正文，也不代为读取、停止或确认。
  const client = target?.client;
  const watched = task?.childThreadId ?? link.targetThreadId;
  const watching = pending && !!info && !accept;
  useLayoutEffect(() => {
    if (!watching || !client) return;
    return client.subscribe(event => {
      if (event.type !== 'thread.changed' || event.threadId !== watched || lock.current) return;
      setInfo(undefined);
      confirm(undefined);
      markChanged(true);
    });
  }, [client, watched, watching]);
  const run = async (action: Operation) => {
    if (disabled || lock.current || !source.supports('delegation.link') || source.connectionState !== 'online') return;
    lock.current = true;
    setBusy(true);
    markChanged(false);
    confirm(undefined);
    fail(false);
    try {
      if (action === 'request') {
        if (link.state === 'unverified') await source.call('delegation.link', { ...base, action: 'stop' });
        return;
      }
      if (!target || !canReceive(target)) return;
      const current = await target.client.call('delegation.lookupLink', {
        id: link.id, environmentId: link.environmentId, threadId: link.targetThreadId,
        action: action === 'withdraw' && review === 'withdraw' && info?.state === 'missing' ? 'withdraw' : 'check',
      });
      if (!canReceive(target) || source.connectionState !== 'online' || !source.supports('delegation.link')) return;
      setInfo(current);
      if (action === 'stop' && link.state === 'stopRequested' && review === 'stop') {
        if (current.state !== 'found' || !canStop(current) || current.task.taskId !== task?.taskId ||
            !original || current.task.attempts[0]?.id !== original.id) return;
        const result = await target.client.call('delegation.control', { action: 'stop', taskId: current.task.taskId,
          threadId: link.targetThreadId, attemptId: original.id, commandId: newClientId() });
        if (canReceive(target)) setInfo({ state: 'found', task: result.task });
      }
      if (action === 'confirm' && accept && (link.state === 'unverified' || link.state === 'stopRequested')) {
        const fresh = receipt(current);
        if (fresh && JSON.stringify(fresh) === JSON.stringify(accept)) {
          await source.call('delegation.link', { ...base, action: 'confirm', expected: link.state, conclusion: fresh });
        }
      }
    } catch {
      setInfo(undefined);
      fail(true);
    } finally {
      setBusy(false);
      lock.current = false;
      if (action === 'request' || action === 'confirm') context.reload();
    }
  };
  return <article ref={article} tabIndex={-1} aria-current={article ? 'true' : undefined}
    className="m-task-history m-link-task" data-linked-task={link.id} data-state={link.state}>
    <div className="m-task-actions">
      <strong dir="auto">{name ?? (en ? 'Environment ' : '环境 ') + link.environmentId.slice(0, 8)}</strong>
      <span>{names[link.state][en ? 1 : 0]}</span>
    </div>
    <small>{new Date(link.createdAt).toLocaleString(en ? 'en' : 'zh-CN')} · #{link.id.slice(0, 8)}</small>
    {!pending && <p className="m-task-hint">{en ? 'Confirmed manually' : '已人工核对'}{'attemptId' in link && ' · ' + link.attemptId}</p>}
    {!target && article && <p role="status">{en ? 'Reconnect and verify the destination to read the result.' : '请恢复目标的连接与控制权限后再读取结果。'}</p>}
    {!target && pending && <p role="status" data-link-offline="">{en ? 'Reconnect both environments and check manually. This task will not be resent.'
      : '请恢复两端的连接和控制权限后手动核对。任务不会重发。'}</p>}
    {target && <>
      <DetailEnvironment.Provider value={target.id}>
        <Link to={'/threads/' + link.targetThreadId} data-link-parent="">{en ? 'Destination chat' : '查看目标对话'} · {link.targetThreadId.slice(0, 8)}</Link>
        {task && original && <>
          <strong dir="auto">{task.title}</strong>
          <div data-link-progress={newer ? original.state : task.state}>
            {en ? 'Attempt 1' : '第 1 次尝试'} · {states[newer ? original.state : task.state][en ? 1 : 0]}
          </div>
          {newer ? <small>{en ? 'Later attempts are managed on the destination.' : '目标已重新尝试，后续尝试由目标单独处理。'}</small>
            : <>
              {task.childThreadId && <Link to={'/threads/' + task.childThreadId} data-link-child="">{en ? 'Open child chat' : '查看子对话'}</Link>}
              {task.result && <pre data-link-result="" dir="auto">{task.result}</pre>}
              {(task.state === 'unknown' || original.unproven || task.waitingForCheckpoint) && <p role="status">
                {en ? 'Verify the exit or checkpoint on the destination first.' : '请先在目标环境核实退出状态或补存检查点。'}</p>}
            </>}
        </>}
      </DetailEnvironment.Provider>
      {changed && <p role="status" data-link-updated="">
        {en ? 'The destination chat changed. Check its status again.' : '目标对话有更新，请重新核对状态。'}</p>}
      {info?.state === 'missing' && <p role="status">{en ? 'No delivery record yet. A delayed request could still arrive.' : '尚无送达记录，原请求仍可能迟到。'}</p>}
      {info?.state === 'withdrawn' && <p role="status">{en ? 'The destination rejected this request permanently.' : '目标已撤回这次请求，迟到的任务不会启动。'}</p>}
    </>}
    {pending && link.state === 'stopRequested' && !accept && <small>
      {en ? 'Check the first attempt on the destination. Stop it there if it is still running.' : '来源已记录请求。请核对目标的第 1 次尝试，若仍在运行可单独停止。'}</small>}
    {error && <p role="alert">{en ? 'No receipt. Refresh and check again.' : '未取得回执，请刷新并重新核对。'}</p>}
    {review ? <div className="m-task-actions">
      <Button variant="ghost" type="button" size="sm" onClick={() => confirm(undefined)}>{en ? 'Cancel' : '取消'}</Button>
      <Button variant="danger" type="button" size="sm" disabled={disabled} data-link-confirm-action="" onClick={() => void run(review)}>
        {review === 'stop' ? (en ? 'Confirm stop on destination' : '确认停止目标上的原尝试') : (en ? 'Confirm withdrawal' : '确认撤回未送达任务')}
      </Button>
    </div> : <div className="m-task-actions">
      {target && <Button variant="secondary" type="button" size="sm" disabled={disabled} data-link-check="" onClick={() => void run('check')}>
        {link.state === 'completed' && !info ? (en ? 'Read result from destination' : '从目标读取结果')
          : (en ? 'Check destination' : '核对目标状态')}
      </Button>}
      {pending && !accept && link.state === 'unverified' && <Button variant="ghost" type="button" size="sm" disabled={disabled}
        data-link-request="" onClick={() => void run('request')}>{en ? 'Request stop' : '记录停止请求'}</Button>}
      {pending && target && info?.state === 'missing' && <Button variant="ghost" type="button" size="sm" disabled={disabled}
        data-link-withdraw="" onClick={() => confirm('withdraw')}>{en ? 'Withdraw' : '撤回未送达任务'}</Button>}
      {target && link.state === 'stopRequested' && info && canStop(info) && <Button variant="ghost" type="button" size="sm" disabled={disabled}
        data-link-stop="" onClick={() => confirm('stop')}>{en ? 'Stop attempt 1' : '停止第 1 次尝试'}</Button>}
      {pending && target && accept && <Button variant="primary" type="button" size="sm" disabled={disabled} data-link-confirm={accept.state}
        onClick={() => void run('confirm')}>{en ? 'Confirm · ' : '确认核对 · '}{names[accept.state][en ? 1 : 0]}</Button>}
    </div>}
  </article>;
}
