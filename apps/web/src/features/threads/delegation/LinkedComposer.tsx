import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@marina/ui';
import { TransportProviderContext, useTransport } from '../../../app/transportContext.ts';
import { useTransportStatus } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { DelegationLink, Transport } from '../../../lib/transport.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { targets, type Target } from '../../dispatch/targets.ts';
import { useInboxEnvironments } from '../../inbox/InboxEnvironments.tsx';
import { driverName, effortName, modelName } from '../models/choice.ts';
import { useTransportCall } from '../shared/hooks.ts';
import { activeLink, canReceive, linkId, regular, submitLinked, type Destination, type TaskInput } from './linked.ts';
import { TaskForm, type TaskFormProps } from './TaskForm.tsx';
import './LinkedTasks.css';

type Props = TaskFormProps & { links?: DelegationLink[] };

export function useLinkedHosts() {
  const client = useTransport();
  const directory = useInboxEnvironments()?.directory;
  return directory && client.supports('delegation.link') ? targets(directory, client, '').filter(t => !t.primary) : [];
}

// 先在来源连接中记录选择。配对失效或取不到目标时保留原指向，绝不让远程表单变成本机表单。
export function LinkedComposer(props: Props) {
  const { thread, links, keep } = props;
  const en = useLocale() === 'en';
  const source = useTransport();
  const online = useTransportStatus() === 'online';
  const hosts = useLinkedHosts();
  const scope = 'delegate.' + thread.id;
  const [key, select] = useVisitState('host', '', scope);
  const [busy, setBusy] = useVisitState('sending', false, scope);
  const options = links ? hosts.filter(t => t.status() !== 'online' || canReceive(t)) : [];
  const destination = options.find(h => h.key === key);
  const owner = JSON.stringify([thread.environmentId, source.session?.id, thread.id, key]);
  return <>
    {(!!key || !!options.length) && <label className="m-link-choice">
      {en ? 'Run on' : '执行环境'}
      <select data-link-host="" value={destination?.id ?? (key ? 'unavailable' : '')} disabled={busy} onChange={e => {
        const next = options.find(t => t.id === e.target.value);
        if (e.target.value && !next) return;
        keep();
        select(next?.key ?? '');
      }}>
        <option value="">{thread.environmentName} · {en ? 'This environment' : '当前环境'}</option>
        {key && !destination && <option value="unavailable" disabled>{en ? 'Destination unavailable' : '原目标不可用'}</option>}
        {options.map(t => <option key={t.key} value={t.id}>{t.name} · {t.address}</option>)}
      </select>
    </label>}
    {!key ? <TaskForm {...props} /> : destination && online && canReceive(destination) ?
      <TransportProviderContext.Provider key={owner} value={destination.client}>
        <DestinationPicker {...props} source={source} target={destination} owner={owner} busy={busy} setBusy={setBusy} />
      </TransportProviderContext.Provider> :
      <p role="status" data-link-unavailable="">{en ? 'Check both connections and permissions. Nothing will be sent automatically.'
        : '请核对两端的连接和授权。恢复后不会自动发送。'}</p>}
  </>;
}

type Remote = Props & { source: Transport; target: Target; owner: string; busy: boolean; setBusy: (busy: boolean) => void };

function DestinationPicker(props: Remote) {
  const { target, owner, keep, busy } = props;
  const en = useLocale() === 'en';
  const [projectId, setProject] = useVisitState('project', '', owner);
  const [parentId, setParent] = useVisitState('parent', '', owner);
  const catalog = useTransportCall('project.list', {}, [target.key]);
  const project = catalog.data?.projects.find(p => p.id === projectId);
  const list = useTransportCall('thread.list', {}, [target.key, projectId], !!project);
  const threads = project ? (list.data?.threads ?? []).filter(t => regular(t, project, target)) : [];
  const parent = threads.find(t => t.id === parentId);
  const check = useTransportCall('delegation.list', { threadId: parentId }, [target.key, projectId, parentId], !!parent);
  const loading = catalog.loading || list.loading || check.loading;
  const error = catalog.error || list.error || check.error;
  return <>
    <label className="m-link-choice">{en ? 'Project on destination' : '目标项目'}
      <select data-link-project="" value={project?.id ?? ''} disabled={!catalog.data || busy} onChange={e => {
        keep(); setParent(''); setProject(e.target.value);
      }}>
        <option value="">{en ? 'Choose an existing project' : '选择已登记的项目'}</option>
        {catalog.data?.projects.map(p => <option value={p.id} key={p.id}>{p.title} · {p.root}</option>)}
      </select>
    </label>
    {project && <label className="m-link-choice">{en ? 'Parent chat on destination' : '目标环境的父对话'}
      <select data-link-thread="" value={parent?.id ?? ''} disabled={!list.data || busy} onChange={e => { keep(); setParent(e.target.value); }}>
        <option value="">{en ? 'Select a project chat' : '选择项目内已有对话'}</option>
        {threads.map(t => <option value={t.id} key={t.id}>{t.title} · {t.id.slice(0, 8)}</option>)}
      </select>
    </label>}
    {loading ? <p role="status">{en ? 'Checking destination…' : '正在核对目标…'}</p>
      : error ? <Button type="button" variant="ghost" size="sm" onClick={() => { catalog.reload(); list.reload(); check.reload(); }}>
        {en ? 'Check destination again' : '重新核对目标'}</Button>
      : !catalog.data?.projects.length ? <p role="status">{en ? 'Open a project there first.' : '请先在目标环境打开一个项目。'}</p>
      : project && !threads.length ? <p role="status">{en ? 'Open a chat in that project first.' : '请先在该项目中建立普通对话。'}</p>
      : parent && project && (check.data?.links && !check.data.createBlocked && !check.data.parent ?
        <RemoteDraft {...props} key={JSON.stringify([project.id, parent.id])} destination={{ target, thread: parent, project }} />
        : <p role="status">{en ? 'Choose a regular chat that can delegate.' : '请选择可委派任务的普通对话。'}</p>)}
  </>;
}

type Review = { data: TaskInput; label: string; clear: () => void };

function RemoteDraft(props: Remote & { destination: Destination }) {
  const { owner, destination, context, source, target, busy, setBusy, links } = props;
  const { project, thread } = destination;
  const en = useLocale() === 'en';
  const scope = JSON.stringify([owner, project.id, thread.id]);
  // 仅在本次访问中保留原草稿的清空函数。回执丢失后由人工核对，不把输入和目标凭据写入历史。
  const [pending, remember] = useVisitState<{ id: string; clear: () => void } | null>('sendingId', null, scope);
  const [error, show] = useVisitState('error', '', scope);
  const [review, setReview] = useState<Review | null>(null);
  const current = useRef(false);
  const lock = useRef(false);
  useLayoutEffect(() => {
    current.current = true;
    return () => { current.current = false; };
  }, []);
  const prior = links?.find(row => row.id === pending?.id);
  useLayoutEffect(() => {
    if (busy || !pending || !prior || activeLink(prior)) return;
    if (prior.state !== 'withdrawn') pending.clear();
    remember(null);
    show('');
  }, [busy, pending, prior, remember, show]);
  const submit = async () => {
    if (!review || lock.current || busy || context.stale || !context.canCreate) return;
    const id = pending?.id ?? linkId();
    lock.current = true;
    setBusy(true);
    show('');
    remember({ id, clear: review.clear });
    try {
      const status = await submitLinked(source, context.threadId, destination, review.data, id, () => current.current);
      if (status === 'accepted') {
        review.clear();
        remember(null);
        if (current.current) props.created('');
      } else if (status === 'changed') {
        show(en ? 'The destination changed. Check the selected project and chat.' : '目标已变化，请重新选择目标项目和对话。');
      }
    } catch {
      show(en ? 'Receipt unavailable. Check the linked task before sending again.' : '未取得回执，请先在下方核对关联任务。');
    } finally {
      lock.current = false;
      setBusy(false);
      setReview(null);
      context.reload();
    }
  };
  if (prior && activeLink(prior)) return <p role="status" data-link-pending="">
    {en ? 'Check the previous request below before delegating again.' : '上次提交尚待核对，请先在下方确认结果。'}</p>;
  if (busy) return <p role="status">{en ? 'Sending…' : '正在提交…'}</p>;
  const data = review?.data;
  return <>
    {error && <p role="alert">{error}</p>}
    {review && data ? <section className="m-task-history m-link-review" data-link-review="">
      <h3>{en ? 'Confirm remote task' : '确认跨环境委派'}</h3>
      <strong dir="auto">{target.name} · {target.address}</strong>
      <bdi>{project.root}</bdi>
      <bdi>{thread.title} · {thread.id.slice(0, 8)}</bdi>
      <div>{[driverName(data.driverId, en), data.providerInstanceId && review.label,
        data.model && modelName(data.model), data.effort && effortName(data.effort, en, data.driverId),
        data.worktree === 'new' ? (en ? 'New worktree' : '独立工作树') : (en ? 'Project root' : '项目根目录')].filter(Boolean).join(' · ')}</div>
      {data.title && <strong dir="auto">{data.title}</strong>}
      <pre dir="auto">{data.prompt}</pre>
      <p>{en ? 'Only this task and its options go to the destination. No chat history or files. Check results and stop requests here manually.'
        : '只向目标发送此任务和执行选项，不附带当前对话或文件。请在此手动核对结果和停止请求。'}</p>
      <div className="m-task-actions">
        <Button size="sm" type="button" variant="ghost" data-link-edit="" onClick={() => setReview(null)}>{en ? 'Edit' : '返回修改'}</Button>
        <Button size="sm" type="button" variant="primary" data-link-submit="" disabled={context.stale} onClick={() => void submit()}>
          {en ? 'Confirm and delegate' : '确认并委派'}
        </Button>
      </div>
    </section> : <TaskForm keep={props.keep} created={props.created} thread={thread}
      context={{ ...context, threadId: thread.id }}
      remote={{ scope, review: (data, label, clear) => { show(''); setReview({ data, label, clear }); } }} />}
  </>;
}
