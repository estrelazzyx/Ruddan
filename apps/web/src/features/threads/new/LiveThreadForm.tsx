import { navigate } from '../../../lib/router.ts';
import { canPlanInMode, type WorkMode } from '@marina/contracts';
import { useSlashCommands } from '../commands/useSlashCommands.tsx';
import { useDeviceSettings } from '../../../lib/deviceSettings.ts';
import { sendOnEnter } from '../../../lib/preferences.ts';
import { WorkModePicker, modeError, modePrompt, pendingModeCommand } from '../commands/WorkModePicker.tsx';
import { ModelButton } from '../models/ModelButton.tsx';
import { acceptsDefault, defaultDriver, useInitialChatDefaults } from '../models/defaults.ts';
import type { ModelChoice } from '../models/choice.ts';
import { modelSources } from '../models/sources.ts';
import { openChatLink } from './chat-entry.ts';
import { Icon } from '../../../app/shell/Icon.tsx';
import './NewThread.css';
import { canManagePaths } from '../../settings/provider-path.ts';
import { instanceMessages as profiles } from '../../settings/instance-messages.ts';
import { IssueInput } from '../shared/Issues.tsx';
import { useId, useRef, useState, type FormEvent, type JSX } from 'react';
import { Button, Input, Textarea, useToast } from '@marina/ui';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { useLocale, useT } from '../../../lib/i18n/index.ts';
import type { PermissionMode, ThreadCreateParams } from '../../../lib/transport.ts';
import { ModeSelect } from '../shared/components.tsx';
import { pickMode } from '../shared/mode.ts';
import { newClientId } from '../shared/format.ts';
import { FolderPicker } from '../../onboarding/FolderPicker.tsx';
import { isHost } from '../../onboarding/model.ts';
import { Link } from '../../../lib/router.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { composerDraft } from '../detail/composer-drafts.ts';
import { toTransportError, useIsTouch, useTransportCall } from '../shared/hooks.ts';
import { newThreadMessages as labels } from './messages.ts';

const access = {
  supervised: ['改动前先询问', 'Ask before changes'],
  autoAcceptEdits: ['自动接受文件改动', 'Auto-accept edits'],
  auto: ['自动执行', 'Run automatically'],
  fullAccess: ['完全访问', 'Full access'],
};
const programs: Record<string, string> = { claude: 'claude', codex: 'codex', opencode: 'opencode' };
function ProgramHint({ name }: { name: string }) {
  const t = useT();
  const client = useTransport();
  const host = 'environmentId' in client ? String(client.environmentId) : '';
  const paths = useTransportCall('provider.paths', {}, [host, client.session?.id]);
  const selected = paths.data?.entries.find(entry => entry.binary === name);
  if (!selected?.path) return null;
  return <details className="m-create__program-path" key={selected.path} data-invalid={!selected.valid || undefined}>
    <summary title={selected.path}>
      <span>{t(labels, selected.valid ? 'pathSet' : 'pathInvalid')}</span>
      <code dir="rtl"><bdi dir="ltr">{selected.path}</bdi></code>
      <Icon name="down" size={13} />
    </summary>
    <p className={selected.valid ? 'm-form__hint' : 'm-form__warning'}>
      {t(labels, selected.valid ? 'customProgram' : 'invalidProgram')} <code>{selected.path}</code>
    </p>
  </details>;
}

function useLaunchFields(scope: string) {
  const [title, setTitle] = useVisitState('title', '', scope);
  const [message, setMessage] = useVisitState('message', '', scope);
  const [program, setProgram] = useState<string | null>(null);
  const [args, setArgs] = useState('');
  return { title, setTitle, message, setMessage, program, setProgram, args, setArgs };
}

/** 真实环境和演示环境使用相同的项目、驱动与创建契约。 */
export function LiveThreadForm(props: {
  onCreated: (threadId: string) => void;
  onCancel: () => void;
  inline?: boolean;
  query?: URLSearchParams;
}): JSX.Element {
  const transport = useTransport();
  const { inline } = props;
  const draft = inline ? 'home' : 'new.' + (history.state?.marinaChat?.form ?? 'page');
  const touch = useIsTouch();
  const [showProject, toggleProject] = useState(!inline);
  const [advanced, expand] = useState(false);
  const [options, setOptions] = useState(false);
  const folderButton = useRef<HTMLButtonElement>(null);
  const optionButton = useRef<HTMLButtonElement>(null);
  const projectId = useId();
  const optionsId = useId();
  const programId = useId();
  const programHintId = useId();
  const online = useTransportStatus() === 'online';
  const en = useLocale() === 'en';
  const t = useT();
  const { toast } = useToast();
  const environment = useTransportCall('env.status', {}, []);
  const adapters = useTransportCall('provider.adapters', {}, []);
  const host = 'environmentId' in transport ? String(transport.environmentId) : '';
  const { sendKey } = useDeviceSettings();
  const initial = useInitialChatDefaults(transport);
  const [changedModel, chooseModel] = useState<ModelChoice>();
  const requested = changedModel ?? initial.choice;
  const selectedProfile = requested?.instanceId ?? '';
  const instances = useTransportCall('provider.instances', {}, [host, transport.session?.id],
    transport.supports('provider.instances') && (!inline || !!selectedProfile));
  const settings = useTransportCall('settings.get', {}, []);

  const [linkOpen, link] = useVisitState('linkOpen', false, draft);
  const query = props.query ?? new URLSearchParams();
  const canBrowse = isHost(transport) && transport.supports('project.folders');
  const [browsing, browse] = useState(false);
  // 项目 ID 是本机完整路径。只在地址中携带对话编号，从当前连接查询项目。
  const sourceId = inline ? '' : query.get('fromThread') ?? '';
  const [pickedRoot, setTarget] = useVisitState<string | null>('project', !inline && query.get('folder') === '1' ? 'add' : null, draft);
  const projects = useTransportCall('project.list', {}, [], showProject || !!pickedRoot);
  const source = useTransportCall('thread.get', { threadId: sourceId }, [sourceId], !!sourceId && pickedRoot === null);
  const original = source.data?.thread;
  const projectRoot = original?.projectId && projects.data?.projects.find(p => p.id === original.projectId)?.root;
  const target = pickedRoot ?? (!sourceId || original?.projectId === null ? '' : projectRoot || 'missing');
  const [editing, editFolder] = useVisitState('editing', false, draft);
  const [path, setPath] = useVisitState<string | null>('path', null, draft);
  const initialBranch = !inline && query.get('worktree') === '1' ? true : null;
  const [branch, setBranch] = useVisitState<boolean | null>('branch', initialBranch, draft);
  const [wanted, setWanted] = useState<PermissionMode | null>(null);
  const [issueText, setIssue] = useVisitState('issue', '', draft);
  const canLink = !inline && transport.supports('thread.issue');
  const linking = canLink && linkOpen;
  const issue = canLink ? issueText : '';
  const [terminalMode, setTerminalMode] = useVisitState('terminalMode', !inline && query.get('terminal') === '1', draft);
  const terminalSource = !inline && adapters.data?.adapters.find(a => a.capabilities.output === 'terminal');
  const available = (adapters.data?.adapters ?? []).filter(a => a.capabilities.output === 'structured');
  const terminal = !!terminalSource && (terminalMode || !available.length);
  // 两种会话的草稿、程序与参数完全分开。切换类型绝不会把任务描述当成命令执行。
  const chatFields = useLaunchFields(draft);
  const terminalFields = useLaunchFields(draft + '.terminal');
  const { title, setTitle, message, setMessage, program, setProgram, args, setArgs } = terminal ? terminalFields : chatFields;
  const compatible = requested && acceptsDefault(requested, available.find(a => a.id === requested.driverId)?.capabilities);
  const staleChoice = !terminal && !!requested && !!adapters.data && !compatible;
  const profile = terminal || !compatible ? '' : selectedProfile;
  const model = compatible ? requested.model ?? '' : '';
  const effort = compatible ? requested.effort : undefined;
  const [busy, setBusy] = useVisitState('busy', false, draft);
  const [error, setError] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const [draftMode, setDraftMode] = useVisitState<WorkMode | null>('workMode', null, draft);
  const attempt = useRef<{ key: string; id: string } | null>(null);
  const driver = terminal && terminalSource ? terminalSource.id : compatible ? requested.driverId : defaultDriver(available);
  const caps = adapters.data?.adapters.find(adapter => adapter.id === driver)?.capabilities;
  const mode = pickMode(caps?.permissionModes ?? [], wanted ?? settings.data?.settings.defaultMode ?? 'supervised');
  const hostPath = environment.data?.workingDirectory ?? environment.data?.dataDir ?? '';
  const shell = /^(?:[a-z]:[\\/]|\\\\)/i.test(hostPath) ? 'cmd.exe' : '/bin/sh';
  const executable = program ?? (terminal ? shell : programs[driver]) ?? '';
  const choices = instances.data?.instances.filter(entry => entry.driverId === driver) ?? [];
  const chosen = choices.find(entry => entry.id === profile);
  const current = caps && { driverId: driver, instanceId: profile || null, label: chosen?.label ?? driver, capabilities: caps };
  const sources = current && (instances.data || !transport.supports('provider.instances'))
    ? modelSources(available, instances.data?.instances ?? [], current, 'create', en) : undefined;
  const project = projects.data?.projects.find((item) => item.root === target);
  const workingDirectory = path ?? (original?.projectId === null ? original.cwd : environment.data?.workingDirectory) ?? '';
  const directory = (project?.root ?? workingDirectory).trim();
  const worktree = Boolean(target) && (branch ?? settings.data?.settings.newThreadsUseWorktree ?? false);
  const worktreeHint = useId();
  const workMode = terminal ? 'chat' : draftMode ?? initial.mode;
  const modes = !terminal && transport.session?.kind !== 'guest' && transport.supports('thread.goal') && transport.supports('thread.send');
  const canPlan = canPlanInMode(caps, mode);
  const changeMode = (value: WorkMode) => {
    setDraftMode(value);
    area.current?.focus({preventScroll:true});
  };
  const modeWarning = modeError(workMode,modes,canPlan,message,en);
  const slash = useSlashCommands({
    text:message, setText:setMessage, textarea:area,
    enabled:!busy && !terminal && transport.session?.kind !== 'guest' && transport.supports('thread.send'),
    actions:{
      chat: modes ? () => changeMode('chat') : undefined,
      goal: modes ? () => changeMode('goal') : undefined,
      plan: modes && canPlan ? () => changeMode('plan') : undefined,
      model: current ? () => form.current?.querySelector<HTMLButtonElement>('[data-model-picker]')?.click() : undefined,
      board: transport.supports('thread.board') ? () => {
        if (!inline && location.hash === '#/threads?view=board') props.onCancel();
        else navigate('/threads?view=board');
      } : undefined,
      terminal: terminalSource ? () => { setTerminalMode(true); expand(false); setError(null); } : undefined,
    },
  });
  const reserved = !terminal && pendingModeCommand(message);
  const canSubmit = !staleChoice && !slash.open && !reserved && !modeWarning && (workMode === 'chat' || !!message.trim()) && online && !browsing && caps && directory && (profile ? !!chosen : !!executable.trim()) && (!target || project || target === 'add');
  const pick = (next: ModelChoice) => {
    if (next.driverId !== driver || next.instanceId !== (profile || null)) {
      setProgram(null);
      setArgs('');
      setWanted(null);
      setError(null);
    }
    chooseModel(next);
  };
  const submit = async (event: FormEvent | null, linked = terminal ? '' : issue) => {
    event?.preventDefault();
    if (busy || !canSubmit || settings.loading || (inline && (!message.trim() || settings.error))) return;
    setBusy(true);
    setError(null);
    try {
      const input: ThreadCreateParams = {
        ...(target ? { projectRoot: directory } : { cwd: directory }),
        ...(chosen ? { providerInstanceId: chosen.id } : {
          driverId: driver, command: [executable.trim(), ...args.split('\n').filter(Boolean)],
        }),
        ...(!terminal && caps?.supportsModelSelection && model.trim() ? { model: model.trim() } : {}),
        ...(!terminal && caps?.supportsTurnEffort && effort ? { effort } : {}),
        ...(linked.trim() ? { issue: linked.trim() } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
        mode: mode ?? 'supervised', worktree: worktree ? 'new' : 'root',
      };
      const create = (params: ThreadCreateParams) => {
        const key = JSON.stringify(params);
        if (attempt.current?.key !== key) attempt.current = { key, id: newClientId() };
        return transport.call('thread.create', { ...params, commandId: attempt.current.id });
      };
      const created = await create(input).catch((cause: unknown) => {
        const issue = toTransportError(cause);
        const data = issue.data as { confirm?: string; hookFiles?: unknown } | null;
        if (issue.code !== 'confirmation_required' || data?.confirm !== 'allowHooks' || !worktree) throw cause;
        const files = Array.isArray(data.hookFiles) ? data.hookFiles.join('\n') : '';
        if (!window.confirm([directory, issue.message, files, en ? 'Allow these Git hooks for this worktree?' : '允许这次创建工作树时运行这些 Git 钩子？'].join('\n'))) return null;
        return create({ ...input, allowHooks: true });
      });
      if (!created) return;
      // 已有对应线程。即使首条发送失败，后续重试也应在该线程进行。
      setMessage('');
      setTitle('');
      if (!terminal) { setIssue(''); link(false); setDraftMode(null); }
      if (created.warning) toast({ title: created.warning, tone: 'warning' });
      if (message.trim()) {
        const buffer = composerDraft(transport, created.thread);
        if (!buffer.read().text) {
          if (workMode !== 'chat') buffer.setMode(workMode);
          buffer.edit(message);
        }
        const finish = transport.supports('thread.send') && buffer.begin(message);
        if (finish) {
          const clientMessageId = newClientId();
          try {
            const sent = await transport.call('thread.send', { threadId: created.thread.id, text: message.trim(), clientMessageId,
              ...(workMode !== 'chat' ? {workMode} : {}) });
            finish(true);
            if (sent.warning) toast({ title: sent.warning, tone: 'info' });
          } catch (failure) {
            finish(false, clientMessageId);
            toast({ title: t(labels, 'sendFailed'), description: toTransportError(failure).message, tone: 'warning' });
          }
        }
      }
      // 等待回执时用户可能已返回列表，甚至打开了另一条待办。只让原表单决定是否跳转。
      if (form.current) props.onCreated(created.thread.id);
    } catch (failure) {
      setError(toTransportError(failure).message);
    } finally { setBusy(false); }
  };
  const failure = error ?? adapters.error?.message ?? projects.error?.message ?? environment.error?.message ??
    (inline ? settings.error?.message : null);
  const prompt = terminal ? (en ? 'First command (optional)' : '输入第一条终端命令（可选）')
    : workMode === 'chat' && !inline ? (en ? 'First message (optional) · / commands' : '第一条消息（可选），/ 查看指令')
      : modePrompt(workMode,en);
  const disabled = busy || !canSubmit || settings.loading || !!(inline && (settings.error || !message.trim()));
  if (inline && adapters.data && !available.length) return <p className="m-form__hint">
    {en ? 'No chat agent is available. ' : '当前没有可用的对话智能体。'}
    {adapters.data.adapters.some(a => a.capabilities.output === 'terminal') &&
      <Link to="/threads?new=1&terminal=1" onClick={openChatLink}>{en ? 'Open a terminal' : '打开终端'}</Link>}
  </p>;
  const submitLabel = terminal ? (message.trim() ? (en ? 'Run command' : '执行命令') : (en ? 'Open terminal' : '创建终端'))
    : issue.trim() ? (en ? 'Create from issue' : '从工单创建') : message.trim() ? (en ? 'Send' : '发送') : t(labels, 'submit');
  const customProgram = !profile && !!caps && ((!terminal && !programs[driver]) || !executable.trim());
  const needsPath = !directory && !environment.loading;
  const missing = target === 'missing' && !source.loading && !!projects.data;
  const folderLabel = project?.title || directory.split(/[\\/]/).filter(Boolean).pop() || directory || (en ? 'Working directory' : '工作目录');
  const folders = <>
    <div className="m-create__project">
    <label className="m-form__field"><span className="m-create__caption"><Icon name="folder" size={14} />{t(labels, 'project')}</span>
      <select autoFocus={!inline && target !== 'missing'} className="m-select m-select--block" value={target} disabled={busy} onChange={(event) => {
        setTarget(event.target.value); setBranch(initialBranch); setError(null); editFolder(false); setPath(null);
      }}>
        {target === 'missing' && <option value="missing" disabled>{missing ? (en ? 'Select a project' : '请重新选择项目') : '…'}</option>}
        <option value="">{t(labels, 'ephemeral')}{!target && directory ? ' · ' + folderLabel : ''}</option>
        {transport.supports('project.open') && <option value="add">{en ? 'Open a local folder…' : '打开本机文件夹…'}</option>}
        {projects.data?.projects.map((item) => <option key={item.id} value={item.root}>{item.title} · {item.root}</option>)}
      </select>
    </label>
    {!inline && !target && !editing && !needsPath && <button type="button" className="m-create__change" data-edit-path=""
      disabled={busy} onClick={() => editFolder(true)}>{en ? 'Change folder' : '换目录'}</button>}
    {target && target !== 'missing' && <label className="m-form__field"><span className="m-create__caption"><Icon name="branch" size={14}/>{t(labels, 'workspace')}</span>
      <select className="m-select" value={worktree ? 'new' : 'root'} disabled={busy}
        aria-describedby={worktree ? worktreeHint : undefined} onChange={(event) => setBranch(event.target.value === 'new')}>
        <option value="root">{t(labels, 'workspaceRoot')}</option>
        <option value="new">{t(labels, 'workspaceWorktree')} · Git</option>
      </select>
    </label>}
    </div>
    {missing && <p role="alert" className="m-form__warning">{en ? 'That project is unavailable. Select another folder.' : '这个项目已不可用，请重新选择。'}</p>}
    {project && <p className="m-create__path" title={project.root}>{project.root}</p>}
    {!project && target !== 'missing' && (inline || editing || target === 'add' || needsPath) &&
      <div className="m-create__directory">
        <label className="m-form__field">
          <span className="m-create__caption">{target ? (en ? 'Project folder' : '项目目录') : (en ? 'Working folder' : '工作目录')}</span>
          <Input required title={directory} value={workingDirectory} disabled={busy}
            autoComplete="off" spellCheck={false} onChange={event => setPath(event.target.value)} placeholder="/path/to/project" />
        </label>
        {canBrowse && <Button type="button" data-browse-folder disabled={busy} onClick={() => browse(true)}>
          <Icon name="folder" size={15} />{en ? 'Browse' : '选文件夹'}
        </Button>}
      </div>}
    </>;
  const projectFields = <>
    {folders}
    {worktree && <p id={worktreeHint} className="m-form__hint">{t(labels, 'workspaceWorktreeHint')}</p>}
  </>;
  const launch = <details open={advanced || customProgram} className="m-create__advanced" onToggle={e => {
      if (customProgram && !e.currentTarget.open) e.currentTarget.open = true;
      else if (!customProgram) expand(e.currentTarget.open);
    }}>
      <summary><Icon name="right" size={13} />{en ? 'More options' : '更多选项'}
        <span>{terminalSource && !terminal ? (en ? 'Title, program, terminal' : '标题、程序、终端')
          : chosen ? (en ? 'Title' : '标题') : (en ? 'Title & launch settings' : '标题、启动设置')}</span></summary>
      <div className="m-create__options">
    <label className="m-form__field m-create__title">
      {t(labels, 'titleField')}
      <Input value={title} disabled={busy} placeholder={t(labels, 'titlePlaceholder')} onChange={e => setTitle(e.target.value)} />
    </label>
    {!profile && <><div className="m-form__field">
      <div className="m-create__program-line">
        <label htmlFor={programId}>{en ? 'Program' : '程序'}</label>
        <div role="status" id={programHintId}>
          {!terminal && online && (advanced || customProgram) && canManagePaths(transport, false) &&
            <ProgramHint name={executable.trim()} />}
        </div>
      </div>
      <Input id={programId} aria-describedby={programHintId} required value={executable} disabled={busy}
        onChange={event => setProgram(event.target.value)} placeholder={en ? 'Executable name or absolute path' : '可执行程序名或绝对路径'} />
    </div>
    {driver === 'opencode' && <p className="m-form__hint">{t(labels, 'openCode')}</p>}
    <label className="m-form__field">{en ? 'Arguments (one per line, optional)' : '启动参数（每行一个）'}
      <Textarea rows={2} value={args} disabled={busy} onChange={(event) => setArgs(event.target.value)} />
    </label></>}
        {terminalSource && !terminal && <button type="button" className="m-create__terminal" data-open-terminal=""
          disabled={busy} onClick={() => { setTerminalMode(true); expand(false); setError(null); }}>
          <Icon name="terminal" size={16} />{en ? 'Open a terminal instead' : '改用终端会话'}
        </button>}
      </div>
    </details>;
  const permissions = terminal ? null : caps && mode ? <div className="m-create__mode">
      <span className={inline ? "m-start__label" : "m-sr"}>{t(labels, 'mode')}</span>
      <ModeSelect capabilities={caps} value={mode} onChange={setWanted} disabled={busy} />
      {mode === 'fullAccess' && <p className="m-form__warning">{t(labels, 'fullAccessWarning')}</p>}
    </div> : caps && <p className="m-form__hint">{en ? 'The program controls its own permissions.' : '程序自行控制权限，Ruddan 不会拦截终端命令。'}</p>;
  const optionsVisible = options || customProgram;
  const closeFolder = () => { toggleProject(false); folderButton.current?.focus(); };
  const closeOptions = () => { setOptions(false); optionButton.current?.focus(); };
  return <>
  <form ref={form} className="m-form m-create" data-inline={inline || undefined} onSubmit={(event) => void submit(event)}
    onKeyDown={event => {
      if (!inline || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
      if (showProject && directory) closeFolder();
      else if (options && !customProgram) closeOptions();
    }}>
    {terminal && <div className="m-create__terminal-notice">
      <div><Icon name="terminal" size={16} />{en ? 'Terminal session' : '终端会话'}
        {available.length > 0 && <button type="button" className="m-create__terminal" data-return-chat=""
          disabled={busy} onClick={() => { setTerminalMode(false); setError(null); }}>
          {en ? 'Back to AI chat' : '返回 AI 对话'}
        </button>}
      </div>
      <p className="m-form__warning">{en ? 'Commands run directly on this host without AI approval.' : '此处的命令会直接在主机上执行，无需智能体审批。'}</p>
    </div>}
    {!terminal && linking && <IssueInput value={issue} setValue={setIssue} disabled={busy}
      start={!message.trim() && canSubmit && !settings.loading ? url => void submit(null, url) : undefined} />}
    {!terminal && !linking && issue && <button type="button" className="m-create__issue" onClick={() => link(true)}>{issue}</button>}
    <div className="m-create__prompt">
      {(inline || transport.supports('thread.send')) && <label className="m-create__body">
        <span className="m-sr">{terminal ? (en ? 'First command' : '第一条命令') : t(labels, 'firstMessage')}</span>
        <Textarea ref={area} {...slash.inputProps} rows={3} value={message} disabled={busy} placeholder={prompt} onChange={e => setMessage(e.target.value)}
          onKeyDown={e => {
            if (slash.onKeyDown(e)) return;
            if (sendOnEnter(e, terminal ? 'mod-enter' : sendKey, touch, !inline)) {
              e.preventDefault();
              if (!disabled) form.current?.requestSubmit();
            }
          }} />
      </label>}
      {slash.menu}
      {staleChoice && <p role="alert" className="m-form__warning">{en
        ? 'The saved model or effort is unavailable. Choose a model before sending.'
        : '已保存的模型或强度不可用，请重新选模型再发送。'}</p>}
      {modeWarning && <p role="status" className="m-work-warning">{modeWarning}</p>}
      {reserved && !slash.open && <p role="status" className="m-work-warning">{en
        ? 'Choose a supported mode and remove the command first.' : '请先选择可用的工作方式，并移除指令。'}</p>}
      <div className="m-create__toolbar">
        {!terminal && canLink && <button type="button" className="m-icon-button" disabled={busy}
          aria-label={en ? 'Link issue' : '关联工单'} title={en ? 'Link issue' : '关联工单'}
          aria-pressed={linking} onClick={() => link(!linking)}><Icon name="review" size={16} /><span className="m-create__tool-label">{en ? 'Issue' : '工单'}</span></button>}
        {inline && <button ref={folderButton} type="button" className="m-start-folder" disabled={busy}
          aria-label={(en ? 'Working folder, ' : '工作目录，') + folderLabel}
          aria-controls={showProject ? projectId : undefined} aria-expanded={showProject} title={directory}
          onClick={() => { setOptions(false); toggleProject(!showProject); }}>
          <Icon name={worktree ? 'branch' : 'folder'} size={16} /><span>{folderLabel}</span><Icon name="down" size={13} />
        </button>}
        {modes && <WorkModePicker value={workMode} change={changeMode} plan={canPlan} disabled={busy} />}
        {current && !terminal && <ModelButton variant="create" current={current} sources={sources}
          value={{ driverId: driver, instanceId: profile || null, model: model || null, effort }}
          disabled={busy} onPick={pick} />}
        {inline && <button className="m-start-send" type="submit" title={en ? 'Send' : '发送'} aria-label={en ? 'Send' : '发送'}
          disabled={disabled} aria-busy={busy}><span>{busy ? (en ? 'Sending' : '发送中') : (en ? 'Send' : '发送')}</span>
          <Icon name="up" size={15} /></button>}
      </div>
    </div>
    {!inline && <>{projectFields}{launch}</>}
    {chosen && <p className="m-form__hint m-create__profile" role="status">{t(profiles, 'use', { name: chosen.label })}</p>}
    {profile && !chosen && !instances.loading && !instances.error &&
      <p role="alert" className="m-form__warning">{t(profiles, 'changed')}</p>}
    {instances.error && !terminal && <div className="m-form__warning" role="alert">
      {t(profiles, 'failedList')} <Button type="button" size="sm" onClick={instances.reload}>{t(profiles, 'retry')}</Button>
    </div>}
    {needsPath && !failure && target !== 'missing' && !projects.loading && <p role="status" className="m-form__hint">
      {en ? 'Choose a working folder before continuing.' : '请先选择工作目录。'}
    </p>}
    {failure && <div role="alert" className="m-form__error">{failure}
      {inline && !error && <Button type="button" size="sm" onClick={() => {
        for (const result of [adapters, projects, environment, settings]) if (result.error) result.reload();
      }}>{t(labels, 'retry')}</Button>}
    </div>}
    {!inline && <div className="m-create__submit">
      {!inline && permissions}
      <div className="m-create__buttons">
        <Button type="button" variant="ghost" onClick={props.onCancel} disabled={busy}>{t(labels, 'cancel')}</Button>
        <Button type="submit" variant="primary" loading={busy} disabled={disabled}>
          {submitLabel}<Icon name={message.trim() ? 'up' : 'right'} size={15} />
        </Button>
      </div>
    </div>}
    {inline && showProject && <div className="m-start__panel" id={projectId}>
      {projectFields}
      <button type="button" className="m-start__done" disabled={!directory} onClick={closeFolder}>{en ? 'Done' : '完成'}</button>
    </div>}
    {inline && caps && <div className="m-start__options">
      <button type="button" ref={optionButton} className="m-start__toggle" aria-expanded={optionsVisible}
        aria-controls={optionsVisible ? optionsId : undefined} disabled={busy || customProgram}
        onClick={() => { toggleProject(false); setOptions(!options); }}>
        <Icon name="sliders" size={14} />{mode ? access[mode][en ? 1 : 0] : (en ? 'Chat options' : '对话选项')}
        <Icon name={optionsVisible ? 'up' : 'down'} size={13} />
      </button>
      {!optionsVisible && mode === 'fullAccess' && <p className="m-form__warning">{t(labels, 'fullAccessWarning')}</p>}
      {optionsVisible && <div className="m-start__panel" id={optionsId}>
        {permissions}
        {launch}
        {!customProgram && <button type="button" className="m-start__done" onClick={closeOptions}>{en ? 'Done' : '完成'}</button>}
      </div>}
    </div>}
  </form>
  {browsing && canBrowse && <FolderPicker method="project.folders" initial={directory} close={() => browse(false)}
    pick={next => {
      setError(null);
      setPath(next);
      browse(false);
      if (inline) closeFolder();
    }} />}
  </>;
}
