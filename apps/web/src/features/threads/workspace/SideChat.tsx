import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Textarea } from '@marina/ui';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { useLocale, useT } from '../../../lib/i18n/index.ts';
import type { PermissionMode } from '@marina/contracts';
import { MODE_HINT_KEY, MODE_LABEL_KEY } from '../shared/components.tsx';
import { sharedMessages } from '../shared/messages.ts';
import { useDeviceSettings } from '../../../lib/deviceSettings.ts';
import { sendOnEnter } from '../../../lib/preferences.ts';
import { Link } from '../../../lib/router.ts';
import type { ThreadSummary } from '../../../lib/transport.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { joinAssignment } from '../delegation/assignment.ts';
import { composerDraft } from '../detail/composer-drafts.ts';
import { ModelButton } from '../models/ModelButton.tsx';
import { useSideModel } from './side-model.ts';
import { driverName, effortName, modelName, sameSource } from '../models/choice.ts';
import { newClientId } from '../shared/format.ts';
import { toTransportError, useDebouncedCallback, useIsTouch, useTransportCall, useTransportEvents } from '../shared/hooks.ts';
import { RelatedLog } from './RelatedLog.tsx';

export function SideChat({ thread, focus, delegate, linkedSide, unpin }: {
  thread: ThreadSummary; focus?: string; delegate?: () => void; linkedSide?: string; unpin?: () => void;
}) {
  const client = useTransport();
  const en = useLocale() === 'en';
  const t = useT();
  const connected = useTransportStatus() === 'online';
  const touch = useIsTouch();
  const { sendKey } = useDeviceSettings();
  const { data, error, reload, refreshing } = useTransportCall('thread.sideChats', {threadId:thread.id}, [thread.id]);
  const [pick, select] = useVisitState<string | null>('side', null, thread.id);
  const [issue, fail] = useState('');
  const [created, keep] = useState<ThreadSummary | null>(null);
  const list = data?.threads ?? [];
  const draftId = 'side.' + thread.id;
  const newDraft = composerDraft(client, {environmentId: thread.environmentId, id:draftId});
  // 来自搜索的标识仅用于匹配当前主对话返回的列表。不能据此直接读取或投递。
  const id = linkedSide ?? pick ?? (newDraft.read().text ? '' : list[0]?.id ?? '');
  // 列表按活动时间更新，其他侧聊收到新消息不能把正在编辑的输入框切走。
  useEffect(() => {
    if (!data || (linkedSide && !data.threads.some(t => t.id === linkedSide && t.environmentId === thread.environmentId))) return;
    if (pick === null || (linkedSide && pick !== id)) select(id);
  }, [pick, data, id, linkedSide, select, thread.environmentId]);
  const input = useRef<HTMLTextAreaElement>(null);
  const active = list.find(item => item.id === id && item.environmentId === thread.environmentId) ??
    (refreshing && !linkedSide && created?.id === id ? created : null);
  const refresh = useDebouncedCallback(reload, 150);
  useTransportEvents(e => {
    if (e.type === 'thread.changed' && (e.threadId === id || e.threadId === thread.id)) refresh();
  });
  const target = active?.id ?? draftId;
  const buffer = useMemo(() => composerDraft(client, {id:target,environmentId:thread.environmentId}),
    [client, client.session?.id, thread.environmentId, target]);
  const draft = useSyncExternalStore(buffer.subscribe,buffer.read);
  const view = active ?? thread;
  const model = useSideModel(client, view, !active, !!data?.canChooseAgent);
  const [permission, change] = useState<PermissionMode>('supervised');
  const [confirm, ask] = useState(false);
  const [changing, lock] = useState(false);
  // 权限只为当前侧聊选择，不写草稿，也不传给下一条新建侧聊。
  const modes = (active ? active.provider : model.source).capabilities.permissionModes;
  const mode = active?.mode ?? (modes.includes(permission) ? permission : 'supervised');
  useEffect(() => {
    change('supervised');
    ask(false);
  }, [id, view.driverId, view.provider.instanceId, view.mode, focus, connected]);
  const writable = client.supports('thread.send') && !thread.isArchived && (id ? !!active && !active.isArchived :
    data?.canCreate && client.supports('thread.createSide'));
  useEffect(() => {
    const field = input.current;
    if (!focus || !writable || id || !field) return;
    field.focus({preventScroll:true});
    field.setSelectionRange(field.value.length, field.value.length);
    field.scrollTop = field.scrollHeight;
  }, [focus, writable, id]);
  const switchable = writable && client.supports('thread.setMode') && (active || data?.canChooseMode === true);
  const locked = !connected || !!error || draft.sending || changing;
  const setMode = async (next: PermissionMode, confirmed = false) => {
    if (!switchable || locked || !modes.includes(next) || next === mode) return;
    if (next === 'fullAccess' && !confirmed) { ask(true); return; }
    ask(false);
    fail('');
    if (!active) { change(next); return; }
    lock(true);
    try {
      const result = await client.call('thread.setMode', {threadId:active.id, mode:next});
      if (result.warning) fail(result.warning);
    } catch (err) {
      fail(toTransportError(err).message);
    } finally { lock(false); reload(); }
  };
  const waiting = active?.status === 'waiting';
  const running = active?.status === 'running';
  const disabled = locked || model.stale || !model.canTransfer || !writable || !draft.text.trim() || confirm || waiting || running || refreshing;
  const submit = async () => {
    if (disabled) return;
    const finish = buffer.begin(draft.text);
    if (!finish) return;
    fail('');
    const key = draft.retryId ?? newClientId();
    try {
      const destination = active ?? (await client.call('thread.createSide', {
        threadId:thread.id, title:[...draft.text.trim().replace(/\s+/g, ' ')].slice(0,54).join(''),
        commandId:key, driverId:thread.driverId, model:thread.model, effort:thread.effort ?? null,
        instanceId:thread.provider.instanceId, ...(model.agent && {agent:model.agent}),
        ...(mode !== 'supervised' && { mode }), ...(mode === 'fullAccess' && {confirmFullAccess:true as const}),
      })).thread;
      // 回执若未到达，只让用户重试原编号。创建与投递在主机分别去重。
      const sent = await model.deliver({threadId:destination.id, text:draft.text.trim(), clientMessageId:key});
      finish(true);
      model.clear();
      change('supervised');
      keep(destination);
      select(destination.id);
      if (sent.warning) fail(sent.warning);
      reload();
    } catch (err) {
      finish(false,key);
      fail(toTransportError(err).message);
    }
  };
  const choose = (key: string) => {
    fail('');
    ask(false);
    change('supervised');
    select(key);
    if (linkedSide) unpin?.();
  };
  // 只复制明确选中的草稿。历史、工具权限和目标主机都不随问题转交给另一个智能体。
  const taskScope = 'tasks.' + thread.id;
  const [assignment, assign] = useVisitState('prompt', '', taskScope);
  const [, creating] = useVisitState('creating', false, taskScope);
  const [starting] = useVisitState('new.busy', false, taskScope);
  const [retry] = useVisitState<unknown>('new.attempt', null, taskScope);
  const [remote, pickHost] = useVisitState('host', '', 'delegate.' + thread.id);
  const [sending] = useVisitState('sending', false, 'delegate.' + thread.id);
  const question = draft.text.trim();
  const next = joinAssignment(assignment, question);
  const append = !!assignment.trim() && next !== assignment;
  const toTask = () => {
    if (!delegate || !data?.canCreate || !question || locked || sending || starting || retry || next.length > 60000) return;
    pickHost('');
    assign(next);
    creating(true);
    delegate();
  };
  const name = en ? 'Side chat' : '侧边聊天';
  return <section className="m-side-chat" data-side-chat="" aria-label={name}>
    {data && <div className="m-side-tools">
      <select className="m-select" data-side-select="" value={id} aria-label={name} disabled={draft.sending || changing}
        onChange={e => choose(e.currentTarget.value)}>
        <option value="">{en ? 'New side chat' : '新的侧边聊天'}</option>
        {list.map((side,i) => <option key={side.id} value={side.id}>{i+1} · {side.title}</option>)}
        {id && !list.some(item => item.id === id) && <option value={id}>{active?.title ?? (en ? 'Unavailable' : '不可用')}</option>}
      </select>
      {data.canCreate && <Button type="button" size="sm" data-side-new="" disabled={!id || draft.sending || changing}
        onClick={() => choose('')}><Icon name="plus" size={14} />{en ? 'New' : '新建'}</Button>}
    </div>}
    <div className="m-side-chat__meta">
      {writable && model.available ? <div className="m-side-chat__model" data-side-model="">
        <ModelButton key={model.base} {...model.picker} disabled={locked || confirm || waiting || running || !!draft.retryId}
          onPick={(choice, source) => {
            if (!sameSource(model.source,source)) change('supervised');
            ask(false);
            fail('');
            model.pick(choice,source);
          }} />
        {model.changed && !draft.retryId && <button type="button" data-side-reset-model=""
          aria-label={en ? 'Undo model change' : '撤销侧聊模型变更'} title={en ? 'Undo model change' : '撤销侧聊模型变更'}
          disabled={locked || confirm} onClick={() => {model.clear(); change('supervised'); fail('');}}><Icon name="close" size={13}/></button>}
      </div> : <span>{[driverName(view.driverId,en),view.model && modelName(view.model),view.effort && effortName(view.effort,en,view.driverId)].filter(Boolean).join(' · ')}</span>}
      {active && <Link data-side-full="" to={'/threads/' + active.id}>{en ? 'Open separately' : '单独打开'} <Icon name="right" size={12} /></Link>}
    </div>
    {writable && model.changed && <small role="status" data-side-next-model="">{model.stale
      ? (en ? 'The original model changed. Check your selection again.' : '原来的模型已变更，请重新选择。')
      : !model.canTransfer ? (en ? 'Switch to supervised access before changing agents.' : '更换智能体前，请先将侧聊调回监督模式。')
      : model.preview ? (en ? 'Only this side chat’s context follows the switch on send.' : '发送时切换，只续接这段侧聊的上下文。')
      : en ? 'Only this side chat will change.' : '仅此侧聊使用所选模型。'}</small>}
    {error ? <Button onClick={reload}>{en ? 'Could not load. Retry' : '读取失败，重试'}</Button> :
      !data ? <p role="status">{en ? 'Loading…' : '正在加载…'}</p>
        : active ? <RelatedLog key={active.id} id={active.id} label={name} source={thread} quote={writable ? 'side' : undefined}/>
        : id ? <p role="status">{en ? 'This chat is unavailable.' : '这段聊天已不可用。'}</p> :
          <div className="m-side-chat__intro"><Icon name="chat" size={23} />
            {writable ? <><h3>{en ? 'Ask without interrupting' : '单独问，不打断主对话'}</h3>
              <p>{en ? 'For example, “Why did this test fail?” Same project files, separate history, model and permissions. Quote a reply to bring it back.'
                : '例如“这个测试为什么失败？”共用项目文件，模型、记录和权限独立。需要时再把回复引用到主对话。'}</p>
              {delegate && data.canCreate && !question && <button className="m-action-link" data-side-assign="" type="button" onClick={() => {
                creating(true);
                delegate();
              }}><Icon name="subtask" size={14} /> {en ? 'Need a fix? Delegate a task' : '要派人修好它？去委派子任务'}</button>}</>
              : <p>{en ? 'No side chats to view.' : '暂无可查看的侧边聊天。'}</p>}
          </div>}
    {writable && <form className="m-side-chat__composer" onSubmit={e => { e.preventDefault(); void submit(); }}>
      {(waiting || running) && <small role="status">{waiting ? (en ? 'Waiting for a reply. Review the request above or open this chat.' : '正在等答复，可在上方查看待办或单独打开。')
        : en ? 'Replying…' : '正在回复…'}</small>}
      {confirm && <div role="alert" data-side-confirm="" className="m-side-access-confirm">
        <strong>{en ? 'Allow full access in this side chat?' : '允许这段侧聊完全访问？'}</strong>
        <p>{en ? 'Commands and edits can run without asking, using the host account. Files are shared with the parent chat.'
          : '将使用主机用户的权限执行命令、修改文件，不再逐次询问。改动会影响主对话共用的目录。'}</p>
        <div className="m-side-tools">
          <Button type="button" size="sm" onClick={() => ask(false)}>{en ? 'Cancel' : '取消'}</Button>
          <Button type="button" size="sm" variant="danger" data-confirm-side-mode="" disabled={locked}
            onClick={() => void setMode('fullAccess', true)}>{en ? 'Allow full access' : '允许完全访问'}</Button>
        </div>
      </div>}
      <Textarea ref={input} rows={2} data-side-input="" aria-label={name} value={draft.text} disabled={draft.sending}
        placeholder={en ? 'Ask in side chat…' : '只发给侧边聊天…'} onChange={e => buffer.edit(e.target.value)}
        onKeyDown={e => { if (!e.nativeEvent.isComposing && sendOnEnter(e,sendKey,touch)) { e.preventDefault(); void submit(); } }} />
      <div className="m-side-tools">
        {!connected ? <small>{en ? 'Offline' : '已离线'}</small> : switchable && modes.length > 1
          ? <label className="m-side-access" data-elevated={mode === 'fullAccess'} title={t(sharedMessages,MODE_HINT_KEY[mode])}>
            <Icon name="lock" size={13}/>
            <select data-side-mode="" aria-label={en ? 'Side chat permissions' : '侧边聊天权限'} value={mode}
              disabled={locked || confirm || !!active?.waitingFor}
              onChange={e => void setMode(e.currentTarget.value as PermissionMode)}>
              {modes.map(item => <option key={item} value={item}>{t(sharedMessages,MODE_LABEL_KEY[item])}</option>)}
            </select>
          </label>
          : <small>{t(sharedMessages,MODE_LABEL_KEY[mode])}</small>}
        <Button type="submit" data-side-submit="" variant="primary" size="sm" disabled={!!disabled} loading={draft.sending}>
          {en ? 'Send to side chat' : '发给侧边聊天'}
        </Button>
      </div>
      {delegate && data?.canCreate && question && !confirm && !draft.retryId && <div className="m-side-transfer">
        {retry ? <small>{en ? 'Check the pending assignment before adding more.' : '请先核对上次委派的回执。'}</small> :
          next.length > 60000 ? <small>{en ? 'Too long to copy into the task draft.' : '内容过长，无法加入子任务草稿。'}</small> :
          <button type="button" data-side-to-task="" className="m-action-link" disabled={locked || sending || starting} onClick={toTask}>
            <Icon name="subtask" size={14}/>{append
              ? (en ? 'Append to task draft' : '追加到子任务草稿')
              : assignment.trim() ? (en ? 'View task draft' : '查看子任务草稿')
              : (en ? 'Copy to task draft' : '复制到子任务草稿')}
          </button>}
        {remote && <small>{en ? 'In this environment only' : '仅当前环境'}</small>}
      </div>}
      {mode !== 'supervised' && <small className="m-side-access-note" role="status">{t(sharedMessages, MODE_HINT_KEY[mode])}</small>}
    </form>}
    {issue && <p role="alert">{issue}</p>}
    {!refreshing && data && !writable && <small>{en ? 'Read only' : '仅查看'}{active && ' · ' + t(sharedMessages,MODE_LABEL_KEY[active.mode])}</small>}
  </section>;
}
