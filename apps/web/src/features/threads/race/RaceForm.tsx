import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Input, Textarea } from '@marina/ui';
import type { RaceSummary, ThreadSummary } from '@marina/contracts';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import type { TransportParams } from '../../../lib/transport.ts';
import { fromThread, type ModelChoice } from '../models/choice.ts';
import { composerDraft } from '../detail/composer-drafts.ts';
import { ModelButton } from '../models/ModelButton.tsx';
import { newClientId } from '../shared/format.ts';
import { toTransportError, useTransportCall } from '../shared/hooks.ts';
import { taskSources } from '../delegation/tasks.ts';
import { candidateName, candidates, defaults, nextOption } from './options.ts';

type Request = TransportParams<'race.create'>;
type Props = {
  thread: ThreadSummary; disabled: boolean; created: (race: RaceSummary) => void;
  reload: () => void; cancel?: () => void; blocked?: string;
};

export function RaceForm({ thread, disabled, created, cancel, reload, blocked }: Props) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const scope = 'race.' + thread.id;
  const [offer, consume] = useVisitState('offer', '', scope, 'thread');
  const [prompt, write] = useVisitState('prompt', '', scope, 'thread');
  const [title, name] = useVisitState('title', '', scope, 'thread');
  const [saved, save] = useVisitState<ModelChoice[] | null>('choices', null, scope, 'thread');
  const [pending, remember] = useVisitState<Request | null>('request', null, scope, 'thread');
  const [busy, lock] = useVisitState('creating', false, scope, 'thread');
  const [error, report] = useVisitState('error', '', scope, 'thread');
  const [review, check] = useState('');
  const sending = useRef(false);
  const identity = [thread.environmentId, client.session?.id];
  const adapters = useTransportCall('provider.adapters', {}, identity, client.supports('provider.adapters'));
  const accounts = useTransportCall('provider.instances', {}, identity, client.supports('provider.instances'));
  const loading = adapters.loading || accounts.loading;
  const failed = adapters.error || accounts.error;
  const sources = taskSources(adapters.data?.adapters ?? [], accounts.data?.instances ?? [], {
    driverId: thread.driverId, instanceId: thread.provider.instanceId, label: thread.provider.label,
    capabilities: thread.provider.capabilities,
  }, en);
  const parent = fromThread(thread);
  const choices = saved ?? defaults(sources, parent);
  const { rows, items, valid } = candidates(sources, parent, choices);
  const next = nextOption(sources, choices, parent);
  const request = { threadId: thread.id, prompt: prompt.trim(), ...(title.trim() && { title: title.trim() }), candidates: items };
  const signature = JSON.stringify(request);
  const ready = !failed && !loading && valid && !blocked && !offer && !!request.prompt && request.prompt.length <= 32000;
  const usable = ready && !disabled;
  const confirming = (review === signature && ready) || !!pending;
  const acceptOffer = useCallback(() => {
    write(offer);
    consume('');
    const buffer = composerDraft(client, thread);
    const before = buffer.read();
    if (before.text === offer && !before.sending && !before.retryId) buffer.edit('');
  }, [client, thread, offer, consume, write]);
  useEffect(() => {
    if (!offer || pending || (prompt && prompt !== offer)) return;
    // 只在表单真正接到文字时转移它。加载失败或用户已经在左侧继续输入时保留原稿。
    acceptOffer();
  }, [prompt, offer, pending, acceptOffer]);

  const start = async () => {
    if (disabled || busy || sending.current || !confirming || !client.supports('race.create')) return;
    // 回执不确定时复用同一不可变请求。已发起的竞速不能被新编辑的字段覆盖。
    const input = pending ?? { ...request, commandId: newClientId() };
    sending.current = true;
    remember(input);
    lock(true);
    report('');
    try {
      const { race } = await client.call('race.create', input);
      remember(null);
      name('');
      write('');
      save(null);
      check('');
      created(race);
    } catch (cause) {
      const issue = toTransportError(cause);
      const uncertain = issue.code === 'outcome_unknown' || client.connectionState !== 'online';
      if (!uncertain) {
        remember(null);
        check('');
      }
      report(uncertain ? en ? 'No receipt. Check the results or retry this exact request.' : '未收到回执。请先核对已有竞速，或重试同一次请求。'
        : en ? 'Could not start. Check the repository and selected agents. (' + issue.code + ')' : issue.message);
    } finally {
      sending.current = false;
      lock(false);
      reload();
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (usable && !confirming) { report(''); save(choices); check(signature); }
  };
  const summary = pending ?? request;
  return <form className="m-race-box m-race-form" onSubmit={submit} data-race-create="">
    <header><h3>{confirming ? en ? 'Review before starting' : '确认竞速安排' :
      en ? 'One task, independent solutions' : '同一任务，分别实现'}</h3>
      {cancel && !confirming && <Button size="sm" type="button" variant="ghost" onClick={cancel}>
        {en ? 'Back to results' : '返回对比'}</Button>}</header>
    <p className="m-task-hint">{en ? 'Each supervised child chat starts from the same Git commit in a separate worktree. Local edits stay here.'
      : '每个子对话在独立工作树中用监督模式执行。起点是同一个 Git 提交，当前未提交的改动不会带过去。'}</p>
    {confirming ? <>
      <div className="m-race-review" data-race-review="">
        <small>{en ? summary.candidates.length + ' supervised child chats' : '监督模式 · ' + summary.candidates.length + ' 个子对话'}</small>
        <strong dir="auto">{summary.title || (en ? 'Shared assignment' : '共同任务')}</strong>
        <p dir="auto">{summary.prompt}</p>
        <code dir="auto">{thread.projectId}</code>
        {summary.candidates.map((item, i) => <div key={i}>
          <b>{String.fromCharCode(65 + i)}</b> {candidateName(item, en)}
          {item.providerInstanceId && <small> · {sources.find(s => s.instanceId === item.providerInstanceId)?.label ?? item.providerInstanceId}</small>}
        </div>)}
      </div>
      <p>{en ? 'This starts ' + summary.candidates.length + ' child chats. Each uses its own quota. You choose what to keep after comparing.'
        : '将启动 ' + summary.candidates.length + ' 个子对话，每个都会单独消耗额度。对比后由你决定保留哪一版。'}</p>
      <div className="m-task-actions">
        {!pending && <Button type="button" variant="secondary" onClick={() => check('')}>{en ? 'Edit' : '修改'}</Button>}
        {pending && !busy && cancel && <Button type="button" variant="secondary" onClick={cancel}>
          {en ? 'Check existing runs' : '查看已有竞速'}</Button>}
        <Button type="button" data-race-confirm-start="" disabled={disabled || busy} onClick={() => void start()}>
          {busy ? en ? 'Starting…' : '启动中…' : pending ? en ? 'Retry same request' : '重试同一次请求' :
            en ? 'Start ' + items.length + ' chats' : '确认启动 ' + items.length + ' 个子对话'}</Button>
      </div>
    </> : <>
      {offer && offer !== prompt && <div className="m-task-actions">
        <Button type="button" size="sm" variant="secondary" onClick={acceptOffer}>{en ? 'Replace draft with /race text' : '用 /race 的文字替换草稿'}</Button>
        <Button type="button" size="sm" variant="ghost" data-race-keep="" onClick={() => consume('')}>{en ? 'Keep draft' : '保留原稿'}</Button>
      </div>}
      <label>{en ? 'Task for all agents' : '共同任务'}
        <Textarea rows={3} value={prompt} data-race-prompt="" required maxLength={32000}
          placeholder={en ? 'Describe the change and how to test it.' : '写下要改什么、怎样验收。例如，修复登录超时并补回归测试。'}
          onChange={e => write(e.target.value)} /></label>
      {prompt.length > 32000 && <p role="alert">{en ? 'Shorten the task to 32,000 characters.' : '请将任务缩短到 32,000 字以内。'}</p>}
      <label>{en ? 'Title (optional)' : '标题（选填）'}
        <Input data-race-title="" maxLength={160} value={title} onChange={e => name(e.target.value)}/></label>
      {failed ? <Button type="button" variant="secondary" onClick={() => { adapters.reload(); accounts.reload(); }}>
        {en ? 'Reload agents' : '重新读取智能体'}</Button> : loading ? <p role="status">{en ? 'Loading agents…' : '正在读取智能体…'}</p>
        : !sources.length ? <p role="status">{en ? 'A chat agent that supports supervision is required.' : '请先配置支持监督模式的对话智能体。'}</p> :
        <div className="m-race-choices">{rows.map(({ current, missing, changed, duplicate, model, effort }, i) =>
          <div className="m-race-option" key={i} data-race-candidate={i}>
            <header><strong>{(en ? 'Solution ' : '方案 ') + String.fromCharCode(65 + i)}</strong>
              {choices.length > 2 && <button className="m-race-link" type="button" data-race-remove=""
                onClick={() => save(choices.filter((_, n) => n !== i))}>{en ? 'Remove' : '移除'}</button>}</header>
            {current && <ModelButton variant="create" current={current} sources={sources}
              value={{ driverId: current.driverId, instanceId: current.instanceId, model, effort }}
              onPick={selection => save(choices.map((row, n) => i === n ? selection : row))} />}
            {current?.instanceId && !missing && <small>{current.label}</small>}
            {(missing || changed || duplicate) && <small role="alert">{missing || changed
              ? en ? 'This choice changed. Select again.' : '该配置已变动，请重新选择。'
              : en ? 'Select another model or agent.' : '请选择不同的智能体或模型。'}</small>}
          </div>)}</div>}
      <div className="m-task-actions">
        {choices.length < 4 && next && !loading && !failed && <Button type="button" variant="secondary" size="sm" data-race-add=""
          onClick={() => save([...choices, next])}>{en ? 'Add solution' : '添加方案'}</Button>}
        <Button type="submit" disabled={!usable} data-race-start="">{en ? 'Review setup' : '核对方案'}</Button>
      </div>
    </>}
    {blocked && !pending && <p className="m-task-hint">{blocked}</p>}
    {error && <p role="alert" data-race-error="">{error}</p>}
  </form>;
}
