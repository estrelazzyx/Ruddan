/**
 * 输入框：发消息、引导当前回合、排队到下一回合（按提供方能力展示，FR-THR-12）。
 * 每条消息带一个幂等标识；没发出去就放回输入框，重发时沿用同一个标识（FR-THR-14）。
 *
 * 相对路径 import 一律带扩展名。
 */
import { lazy, Suspense, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX, type KeyboardEvent } from 'react';
import type { Selection } from './ProviderSwitchDialog.tsx';
import { composerDraft } from './composer-drafts.ts';
import { Button, Textarea, useToast } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale, useT } from '../../../lib/i18n/index.ts';
import type { ThreadSummary, WorktreeInstallation } from '../../../lib/transport.ts';
import { newClientId } from '../shared/format.ts';
import { toTransportError, useIsTouch } from '../shared/hooks.ts';
import { useMentions } from './useMentions.tsx';
import { DetailEnvironment, Link, navigate, inEnvironment } from '../../../lib/router.ts';
import { OpenPalette } from '../../command-palette/Entry.tsx';
import { findMessages } from '../find/target.ts';
import type { AssignmentOffer } from '../delegation/assignment.ts';
import { pendingDelegateCommand, pendingFindCommand, pendingRaceCommand, pendingSideCommand, type SlashActions } from '../commands/slash.ts';
import { useSlashCommands } from '../commands/useSlashCommands.tsx';
import { useDeviceSettings } from '../../../lib/deviceSettings.ts';
import { sendOnEnter } from '../../../lib/preferences.ts';
import { WorkModePicker, modeError, modePrompt, pendingModeCommand } from '../commands/WorkModePicker.tsx';
import { ThreadWorkBar } from '../commands/ThreadWorkBar.tsx';
import { openChatLink, startChat } from '../new/chat-entry.ts';
import { ModelButton } from '../models/ModelButton.tsx';
import { Icon } from '../../../app/shell/Icon.tsx';
import { changeKind, driverName, fromThread, type ModelChoice } from '../models/choice.ts';
import type { ProviderTarget } from '@marina/contracts';
import { MessageContext, ContextChips, canAttach, emptyContext, encodeContext, type ContextDraft } from './MessageContext.tsx';
import { detailMessages } from './messages.ts';
import { WorkspaceInstall, installationAllowsSend } from './WorkspaceInstall.tsx';
import { awaitingProvider, canPlanInMode } from '@marina/contracts';
import { installMessages } from './install-messages.ts';
import './Composer.css';
import { ReplySelection } from './ReplySelection.tsx';
import { CheckpointRecovery } from './CheckpointRecovery.tsx';

const ProviderSwitchDialog = lazy(() => import('./ProviderSwitchDialog.tsx'));

export interface ComposerProps {
  recipient?: string | null;
  thread: ThreadSummary | null;
  running: boolean;
  pendingApproval: boolean;
  pendingQuestion: boolean;
  onAccepted: () => void;
  openTerminal?: () => void;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  openShell?: () => void;
  workspaceActions?: Pick<SlashActions, 'side' | 'files' | 'browser' | 'pr'>;
  openTasks?: (proposal: AssignmentOffer) => void;
  openRace?: (proposal:string) => void;
  openHistory?: () => void;
  reported?: string;
  work?: import('@marina/contracts').ThreadWork;
}

type Entry = 'steer' | 'queue';

export function Composer(props: ComposerProps): JSX.Element {
  const t = useT();
  const { toast } = useToast();
  const transport = useTransport();
  const foreign = useContext(DetailEnvironment);
  const palette = useContext(OpenPalette);
  const touch = useIsTouch();
  const en = useLocale() === 'en';
  const [cancelling, setCancelling] = useState(false);
  const { thread } = props;
  const buffer = useMemo(() => composerDraft(transport, thread), [transport, transport.session?.id, thread]);
  const { text, sending, retryId, mode: draftMode } = useSyncExternalStore(buffer.subscribe, buffer.read);
  const [draft, setDraft] = useState(emptyContext);
  // 服务端已收下这次选择。新摘要到达前，界面继续显示刚确认的模型。
  const [accepted, setAccepted] = useState<{ seq: number; choice: ModelChoice }>();
  const [preset, setPreset] = useState<ProviderTarget>();
  const [dialog, setDialog] = useState(false);
  const [selection, select] = useState<Selection | null>(null);
  const [quick, setQuick] = useState<{ target: ProviderTarget; error?: string } | null>(null);
  const preparing = useRef(0);
  useEffect(() => () => { preparing.current++; }, [transport, thread?.id]);
  const [stale, setStale] = useState(false);
  const staged = !!draft.model || draft.effort !== undefined;
  const rich = Boolean(staged || draft.files.length || draft.references.length);
  const settling = accepted && accepted.seq === thread?.lastSeq ? accepted.choice : undefined;
  const choice = quick?.target ?? selection?.target ?? (thread && (staged ? { ...fromThread(thread),
    model: draft.model ?? thread.model, effort: draft.effort ?? undefined } : settling ?? fromThread(thread)));
  const preferences = useDeviceSettings();
  const [selectedEntry, setEntry] = useState<Entry>();
  const entry = selectedEntry ?? preferences.followUp;
  const localArea = useRef<HTMLTextAreaElement>(null);
  const area = props.inputRef ?? localArea;
  /** 上一次没发出去的那条：同一段文字重发时沿用它的标识。 */
  const unsent = useRef<{ text: string; clientMessageId: string } | null>(null);

  const [install, setInstall] = useState<WorktreeInstallation | null>(null);
  const [installRevision, setInstallRevision] = useState(0);
  const worktree = transport.kind === 'live' && thread?.workspace === 'worktree' && !thread.isArchived;
  const localInstall = worktree && !transport.session && transport.supports('workspace.installInfo');
  const needsCheckpoint = thread?.statusReason === 'checkpoint-failed' && !thread.isArchived;
  const waiting = thread?.status === 'waiting' && (thread.waitingFor?.wakeSource === 'thread' || thread.waitingFor?.wakeSource === 'timer');
  const blocked = waiting || needsCheckpoint || thread?.statusReason === 'checkpoint:interrupted' ||
    (localInstall && (!installationAllowsSend(install) || install?.threadId !== thread?.id));
  const capabilities = thread?.provider.capabilities;
  const structured = transport.kind === 'live' && thread && capabilities?.output === 'structured';
  const modes = !!structured && transport.session?.kind !== 'guest' && transport.supports('thread.goal');
  const pending = props.pendingApproval || props.pendingQuestion;
  const working = props.work?.plan?.state === 'writing';
  const workMode = draftMode ?? (props.work?.plan ? 'plan' : 'chat');
  const replying = pending && !draftMode;
  const modeForSend = !replying && (workMode !== 'chat' || props.work?.plan) ? workMode : undefined;
  const canPlan = selection ? !!selection.preview.supportsPlan : canPlanInMode(capabilities,thread?.mode);
  const modeWarning = replying ? null : modeError(workMode, modes, canPlan, text, en);
  const canSteer = Boolean(!working && !modeForSend && props.running && capabilities?.supportsSteer && !awaitingProvider(thread));
  const canQueue = Boolean(!working && !modeForSend && props.running && capabilities?.supportsQueue);
  const steer = !selection && !rich && canSteer && (!canQueue || entry === 'steer');
  const queued = thread?.pendingFollowUps ?? 0;
  const canSwitch = transport.kind === 'live' && transport.session?.kind !== 'guest' &&
    transport.supports('thread.previewSwitch') && transport.supports('thread.switchProvider');
  const switchDisabled = !canSwitch || blocked || props.running || props.pendingApproval || props.pendingQuestion ||
    thread?.status === 'waiting' || thread?.statusReason === 'background:running' || queued > 0;
  const pendingFind = structured && pendingFindCommand(text);
  const pendingDelegate = structured && pendingDelegateCommand(text);
  const pendingSide = structured && pendingSideCommand(text);
  const pendingRace = structured && pendingRaceCommand(text);
  const reserved = structured && (pendingFind || pendingSide || pendingDelegate || pendingRace || pendingModeCommand(text));
  const busyWork = props.running || pending || thread?.status === 'waiting' || queued > 0 || thread?.statusReason === 'background:running';
  const cannotSend = blocked || !!modeWarning || reserved || !!modeForSend && busyWork || !!quick || !!selection && (switchDisabled || stale || !!draft.model?.trim());
  const choose = (next: Selection | null) => {
    preparing.current++;
    setQuick(null);
    select(next);
    setPreset(undefined);
    if (next) setDraft(({ references, files }) => ({ references, files }));
    setDialog(false);
    setStale(false);
    unsent.current = null;
  };
  const edit = (next: ContextDraft) => { unsent.current = null; setDraft(next); };
  // 在本机准备交接。切换和传递上下文只会随下一次显式发送一起提交。
  const prepare = async (target: ProviderTarget) => {
    if (!thread || switchDisabled || sending) return;
    choose(null);
    const revision = preparing.current;
    setQuick({ target });
    if (!touch) requestAnimationFrame(() => area.current?.focus({ preventScroll:true }));
    try {
      const preview = await transport.call('thread.previewSwitch', { threadId: thread.id, target });
      if (preparing.current !== revision) return;
      choose({ target, preview, images: !!preview.supportsImages });
    } catch (err) {
      if (preparing.current !== revision) return;
      const issue = toTransportError(err);
      setQuick({ target, error: !en ? issue.message : issue.code === 'not_found'
        ? 'Check the target program and account.' : 'Unable to switch yet. Check the session or retry.' });
    }
  };
  const pick = (next: ModelChoice) => {
    if (!thread) return;
    const change = changeKind(fromThread(thread), next, thread.provider.capabilities);
    if (change === 'preview') {
      void prepare({ ...next, history: 'auto', maxChars: 8192 });
      return;
    }
    choose(null);
    edit({ files: draft.files, references: draft.references,
      ...(change === 'turn' && next.model && next.model !== thread.model ? { model: next.model } : {}),
      ...(change === 'turn' && (next.effort || (thread.effort && thread.model === next.model))
        ? { effort: next.effort ?? null } : {}) });
    if (!touch) requestAnimationFrame(() => area.current?.focus({ preventScroll: true }));
  };
  const addFiles = (files: FileList) => {
    const next = [...draft.files, ...Array.from(files)];
    if (!canAttach(next)) {
      toast({ title: en ? 'Up to 20 files, 512 KiB total' : '最多 20 个文件，合计不超过 512 KiB', tone: 'danger' });
      return;
    }
    edit({ ...draft, files: next });
  };

  const cancel = async () => {
    if (!thread || cancelling) return;
    setCancelling(true);
    try {
      await transport.call('thread.followUp.cancel', { threadId: thread.id, commandId: newClientId() });
    } catch (error) {
      toast({ title: toTransportError(error).message, tone: 'danger' });
    } finally { setCancelling(false); }
  };

  // 输入框跟着内容长高，最高约七行。
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(el.scrollHeight, 176)}px`;
  }, [text]);

  const send = async (): Promise<void> => {
    const value = selection ? text : text.trim();
    if (!value.trim() || !thread || thread.isArchived || sending || cannotSend || dialog || slash.open) return;
    if (rich && props.running && (!canQueue || staged)) {
      toast({ title: en ? 'Wait for this turn to finish' : '请等当前回合结束后再发送', tone: 'info' });
      return;
    }
    const key = JSON.stringify([thread.id, value, modeForSend, steer, selection?.preview.version, draft.model, draft.effort === null ? 'default' : draft.effort,
      draft.references.map(ref => ref.id), draft.files.map(f => [f.name, f.size, f.lastModified])]);
    // 重连时原回合可能还在运行，发送按钮自动变成引导，未编辑的纯文本仍是同一条消息。
    const plain = !rich && !selection; // 工作方式与文本一同保留，换模式会清除旧回执。
    const clientMessageId = unsent.current?.text === key ? unsent.current.clientMessageId : (plain && retryId) || newClientId();
    const finish = buffer.begin(text);
    if (!finish) return;
    unsent.current = null;

    let sent = false;
    let retry = retryId;
    try {
      if (steer) {
        await transport.call('thread.steer', { threadId: thread.id, text: value, clientMessageId });
      } else {
        const context = await encodeContext(draft);
        if (localInstall && install && (install.state === 'pending' || install.state === 'failed')) {
          const current = await transport.call('workspace.installInfo', { threadId: thread.id });
          if (current.version !== install.version || !installationAllowsSend(current)) {
            setInstall(null);
            setInstallRevision(n => n + 1);
            toast({ title: t(installMessages, 'changed'), tone: 'danger' });
            return;
          }
        }
        const message = { threadId: thread.id, text: value, clientMessageId, ...context, ...(modeForSend ? {workMode:modeForSend} : {}) };
        const result = selection
          ? await transport.call('thread.switchProvider', { ...message, target: selection.target, expectedVersion: selection.preview.version })
          : await transport.call('thread.send', { ...message, ...(canQueue ? { followUp: 'queue' as const } : {}) });
        if (result.warning) toast({ title: t(detailMessages, 'acceptedWithNote', { warning: result.warning }), tone: 'info' });
      }
      if ((selection || staged) && choice) setAccepted({ seq: thread.lastSeq, choice });
      setDraft(emptyContext);
      if (selection) choose(null);
      if (!steer && !props.running && capabilities?.output === 'structured') props.onAccepted();
      sent = true;
    } catch (error) {
      // 没发出去：内容放回输入框，同一段文字重发不会重复。
      unsent.current = { text: key, clientMessageId };
      retry = plain ? clientMessageId : undefined;
      if (selection && toTransportError(error).code === 'conflict') setStale(true);
      toast({
        title: t(detailMessages, 'sendFailed', { message: toTransportError(error).message }),
        description: t(detailMessages, 'sendKept'),
        tone: 'danger',
        durationMs: 8000,
      });
    } finally {
      finish(sent, retry);
    }
  };

  const disabled = sending || !thread || thread.isArchived;

  const mentions = useMentions({
    area, thread, enabled: !!structured && !disabled && !dialog,
    offerModels: !selection && !props.running && !props.pendingApproval && !props.pendingQuestion && !blocked,
    references: draft.references, value: text, edit: buffer.edit, pick,
    reference: item => edit({ ...draft, references: [...draft.references, item] }),
  });

  const modelDisabled = disabled || !structured || !!settling || props.running ||
    (canSwitch ? switchDisabled : !(capabilities?.supportsTurnModel || capabilities?.supportsTurnEffort));
  const toolbar = (selector: string) =>
    area.current?.closest('.m-composer')?.querySelector<HTMLElement>(selector)?.click();
  const changeMode = (mode: import('@marina/contracts').WorkMode) => {
    buffer.setMode(mode);
    unsent.current = null;
    area.current?.focus({preventScroll:true});
  };
  const global = !foreign && transport.session?.kind !== 'guest';
  const slash = useSlashCommands({
    text, setText: buffer.edit, textarea: area,
    enabled: !!structured && !disabled && !dialog && !mentions.opened && transport.session?.kind !== 'guest',
    actions: {
      chat: modes ? () => changeMode('chat') : undefined,
      goal: modes ? () => changeMode('goal') : undefined,
      plan: modes && canPlan ? () => changeMode('plan') : undefined,
      model: !modelDisabled ? () => toolbar('[data-model-picker]') : undefined,
      new: global && transport.supports('thread.create') && thread ? () => startChat('/threads?new=1&fromThread='+encodeURIComponent(thread.id)) : undefined,
      attach: () => toolbar('.m-context input[type=file]'),
      mention: mentions.available ? mentions.toggle : undefined,
      ...props.workspaceActions,
      side: props.workspaceActions?.side && thread ? () => {
        const question = buffer.read().text;
        const other = composerDraft(transport, { id: 'side.' + thread.id, environmentId: thread.environmentId });
        const previous = other.read();
        if (question && (previous.sending || previous.retryId)) {
          buffer.edit(text);
          toast({title: en ? 'Check the pending side message first.' : '请先确认上一条侧边消息的发送结果。'});
          return;
        }
        if (question) other.edit([previous.text, question].filter(Boolean).join('\n\n'));
        buffer.edit('');
        props.workspaceActions?.side?.();
      } : undefined,
      race: props.openRace ? () => props.openRace?.(buffer.read().text) : undefined,
      delegate: props.openTasks ? () => {
        const body = buffer.read().text;
        // 等待本对话允许委派、子任务草稿接收后再移走指令。拒绝或取消时不会误发到主对话。
        if (body.trim()) buffer.edit(text);
        props.openTasks?.({ text: body, command: text });
      } : undefined,
      terminal: props.openShell, history: props.openHistory,
      changes: thread && transport.supports('change.get') ? () => navigate(inEnvironment('/review/'+thread.id,foreign)) : undefined,
      board: global && transport.supports('thread.board') ? () => navigate('/threads?view=board') : undefined,
      review: global && transport.supports('change.get') ? () => navigate('/review') : undefined,
      settings: global && transport.supports('settings.get') ? () => navigate('/settings') : undefined,
      find: () => {
        const term = buffer.read().text;
        if (findMessages(area.current, term) && term) buffer.edit('');
      },
      search: global && palette ? () => palette() : undefined,
    },
  });

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (slash.onKeyDown(event)) return;
    if (mentions.keyDown(event)) return;
    // 触屏上回车用来换行；输入法组字时的回车不发送。
    if (sendOnEnter(event, preferences.sendKey, touch)) {
      event.preventDefault();
      void send();
    }
  };

  const hint = waiting ? (en ? 'You can keep drafting. End the wait before sending.' : '可以继续写草稿，结束等待后再发送。')
    : props.pendingApproval
    ? t(detailMessages, 'hintApprovalPending')
    : props.pendingQuestion
      ? t(detailMessages, 'hintQuestionPending')
      : thread?.statusReason === 'working-tree-setup'
        ? t(detailMessages, 'hintSetup')
        : props.running && canSteer && canQueue
          ? t(detailMessages, 'hintRunning')
          : touch
            ? ''
            : preferences.sendKey === 'mod-enter'
              ? (en ? '⌘/Ctrl + Enter to send · Enter for a new line' : '⌘ / Ctrl + Enter 发送，回车换行')
              : t(detailMessages, 'hintEnter');

  const destination = selection && (selection.target.instanceId ? selection.preview.label : driverName(selection.target.driverId, en));
  const sendLabel = selection ? (en ? 'Switch & send' : '切换并发送')
    : props.running && (canSteer || canQueue) ? t(detailMessages, steer ? 'steer' : 'queue') : t(detailMessages, 'send');
  const regularHint = !waiting && !props.pendingApproval && !props.pendingQuestion && !props.running && thread?.statusReason !== 'working-tree-setup';
  return (
    <div className="m-composer" onDragOver={event => {
      if (structured && !disabled && event.dataTransfer.types.includes('Files')) event.preventDefault();
    }} onDrop={event => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      if (structured && !disabled) addFiles(event.dataTransfer.files);
    }}>
      {structured && thread && !thread.delegatedFrom && !thread.sideOf && !disabled && !dialog &&
        transport.session?.kind !== 'guest' && (props.workspaceActions?.side || props.openTasks) &&
        <ReplySelection thread={thread} input={area} side={props.workspaceActions?.side} delegate={props.openTasks} />}
      {needsCheckpoint && thread && transport.supports('checkpoint.list') && transport.supports('checkpoint.retry') &&
        <CheckpointRecovery thread={thread} />}
      {localInstall && thread && <WorkspaceInstall key={thread.id} thread={thread} revision={installRevision} onChange={setInstall} />}
      {worktree && transport.session && thread?.statusReason === 'install-not-approved' &&
        <p className="m-composer__hint">{t(installMessages, 'remote')}</p>}
      {queued > 0 && <div className="m-composer__queue" role="status">
        <span>{en ? queued + ' queued' : queued + ' 条消息正在排队'}</span>
        {transport.supports('thread.followUp.cancel') && <Button size="sm" variant="ghost" disabled={cancelling} onClick={() => void cancel()}>
          {en ? 'Cancel all queued messages' : '取消全部排队消息'}
        </Button>}
      </div>}
      {dialog && thread && <Suspense fallback={<p role="status">{en ? 'Loading…' : '正在加载…'}</p>}>
        <ProviderSwitchDialog thread={thread} initial={selection} preset={preset} close={() => { setPreset(undefined); setDialog(false); }} select={choose} />
      </Suspense>}
      {quick && <div className="m-switch-selection" data-switch-pending="" role={quick.error ? 'alert' : 'status'}>
        <span>{quick.error || (en ? 'Preparing the selected model…' : '正在准备切换模型…')}</span>
        {quick.error && <Button size="sm" variant="ghost" data-switch-retry="" disabled={disabled || switchDisabled}
          onClick={() => void prepare(quick.target)}>{en ? 'Retry' : '重试'}</Button>}
        <Button size="sm" variant="ghost" data-switch-clear="" onClick={() => choose(null)}>{en ? 'Cancel' : '取消'}</Button>
      </div>}
      {selection && <div className="m-switch-selection" role="status" data-switch-selected={selection.preview.history}>
        <span>{stale ? (en ? 'Conversation changed. Preview again before sending.' : '对话已更新，发送前请重新预览')
          : selection.preview.history === 'transfer' && selection.preview.context
            ? en ? 'Send relevant context to ' + destination : '发送时将相关上下文交给 ' + destination
            : selection.preview.history === 'native' ? (en ? 'Continue this session' : '沿用当前会话')
              : en ? 'New session with ' + destination : '由 ' + destination + ' 开始新会话'}</span>
        <Button size="sm" variant="ghost" data-switch-edit="" disabled={disabled || switchDisabled}
          onClick={() => setDialog(true)}>{stale ? (en ? 'Review' : '重新预览') : (en ? 'Context' : '上下文')}</Button>
        <Button size="sm" variant="ghost" data-switch-clear="" disabled={disabled}
          onClick={() => choose(null)}>{en ? 'Undo' : '撤销'}</Button>
      </div>}
      {!selection && !rich && props.running && canSteer && canQueue ? (
        <div className="m-form__radios" role="radiogroup" aria-label={t(detailMessages, 'hintRunning')}>
          <label className="m-form__radio">
            <input type="radio" name="composer-entry" checked={entry === 'steer'} onChange={() => setEntry('steer')} />
            {t(detailMessages, 'steer')}
          </label>
          <label className="m-form__radio">
            <input type="radio" name="composer-entry" checked={entry === 'queue'} onChange={() => setEntry('queue')} />
            {t(detailMessages, 'queue')}
          </label>
        </div>
      ) : null}
      {thread && modes && props.work && <ThreadWorkBar threadId={thread.id} work={props.work} disabled={disabled}
        canExecute={!busyWork && !blocked && !quick && !selection && !rich && !text.trim() && workMode === 'plan' && !modeWarning}
        onChange={props.onAccepted} />}
      {modeWarning && <p role="status" className="m-work-warning">{modeWarning}</p>}
      {pendingDelegate && !slash.open && <p role="status" className="m-work-warning">{en
        ? 'Choose Delegate to draft a child task. Remove the command to send here.'
        : '选「派给子对话」起草子任务。要发到当前对话，请先去掉指令。'}</p>}
      {pendingSide && !slash.open && <p role="status" className="m-work-warning">{en
        ? 'Select Side chat from the command menu, or remove the command to send here.'
        : '请在指令菜单选择侧边聊天，或移除指令后发到当前对话。'}</p>}
      {pendingRace && !slash.open && <p role="status" className="m-work-warning">{en
        ? 'Choose Compare solutions, or remove /race to send here.'
        : '请选择多方案竞速，或移除指令后发到当前对话。'}</p>}
      {pendingFind && !slash.open && <p role="status" className="m-work-warning">{en
        ? 'Choose a search command or remove the prefix to send a message.'
        : '请在指令菜单选择查找，或去掉指令后发送消息。'}</p>}
      {reserved && !pendingFind && !pendingSide && !pendingDelegate && !pendingRace && !slash.open && <p role="status" className="m-work-warning">{en
        ? 'Choose a supported mode, then enter your message without the command.'
        : '请先选择可用的工作方式，再移除指令发送正文。'}</p>}
      <ContextChips draft={draft} change={edit} disabled={disabled} />
      {props.recipient && <div className="m-chat-recipient" data-message-for={thread?.id}>
        <Icon name={thread?.delegatedFrom ? 'branch' : 'chat'} size={13} />
        <b>{en ? 'To ' : '发给'}{props.recipient}</b>
        <span dir="auto">{thread?.title}</span>
      </div>}
      <div className="m-composer__box">
        <Textarea
          ref={area}
          className="m-composer__textarea"
          value={text}
          rows={1}
          disabled={disabled}
          placeholder={replying ? (en ? 'Reply to the pending request…' : '回复上方待办…')
            : workMode !== 'chat' ? modePrompt(workMode, en, !!props.work?.plan)
            : canSteer && canQueue ? t(detailMessages, 'composerPlaceholderBusy')
            : capabilities?.output === 'terminal' ? (en ? 'Enter a terminal command…' : '输入终端命令…')
            : structured && mentions.available && transport.session?.kind !== 'guest'
              ? (en ? 'Message · / commands · @ mention' : '输入消息，/ 指令，@ 引用')
            : t(detailMessages, 'composerPlaceholder')}
          aria-label={props.recipient ? (en ? 'Message ' : '发给') + props.recipient : t(detailMessages, 'send')}
          aria-autocomplete={mentions.available ? 'list' : undefined}
          aria-controls={mentions.controls} aria-activedescendant={mentions.active}
          {...slash.inputProps}
          onChange={(event) => mentions.update(event.currentTarget)}
          onClick={mentions.close}
          onKeyDown={handleKeyDown}
          onPaste={event => {
            if (!structured || disabled || !event.clipboardData.files.length) return;
            event.preventDefault();
            addFiles(event.clipboardData.files);
          }}
        />
        {slash.menu}
        <div className="m-composer__toolbar">
          {props.openTerminal && <button className="m-composer__terminal" type="button" data-raw-terminal=""
            title={t(detailMessages, 'rawTerminal')} onClick={props.openTerminal}>
            <Icon name="panelBottom" size={16} />{en ? 'Output' : '终端输出'}
          </button>}
          {structured && <MessageContext mentions={mentions} thread={thread} addFiles={addFiles} disabled={disabled}
            targetImages={selection?.images} />}
          {modes && <WorkModePicker value={workMode} change={changeMode} plan={canPlan} disabled={disabled || !!quick} />}
          <div className="m-composer__controls">
            {staged && !selection && !quick && <button className="m-icon-button m-composer__reset" type="button"
              disabled={disabled} onClick={() => edit({ files: draft.files, references: draft.references })}
              title={en ? 'Undo model change' : '撤销模型变更'} aria-label={en ? 'Undo model change' : '撤销模型变更'}>
              <Icon name="close" size={14} /></button>}
            {thread && !foreign && capabilities?.output === 'terminal' && transport.supports('thread.create') &&
              <Link className="m-composer__terminal" onClick={openChatLink} to={'/threads?new=1&fromThread=' + encodeURIComponent(thread.id)}
                title={en ? 'Start a new chat with an AI model' : '新建对话并选择模型'}>
                <Icon name="compose" size={15} />{en ? 'New AI chat' : '新建 AI 对话'}
              </Link>}
            {thread && capabilities && capabilities.output !== 'terminal' && choice && <ModelButton
              current={{ driverId: thread.driverId, instanceId: thread.provider.instanceId, label: thread.provider.label, capabilities }}
              reported={!quick && !selection && !staged && !settling ? props.reported : undefined}
              variant={canSwitch ? 'switch' : 'turn'}
              onHistory={canSwitch && !selection && !quick && !switchDisabled ? () => {
                setPreset({ ...choice, history: 'fresh', maxChars: 8192 });
                setDialog(true);
              } : undefined}
              value={choice}
              disabled={modelDisabled}
              onPick={pick} />}
            <div className="m-composer__row">
              <Button variant="primary" aria-label={sendLabel} title={sendLabel} loading={sending}
                disabled={disabled || !!cannotSend || slash.open || !text.trim()} onClick={() => void send()}>
                <Icon name="up" size={19} /><span className="m-sr">{sendLabel}</span>
              </Button>
            </div>
          </div>
        </div>
      </div>
      {hint && <p className={regularHint ? 'm-sr' : 'm-composer__hint'}>{hint}</p>}
    </div>
  );
}
