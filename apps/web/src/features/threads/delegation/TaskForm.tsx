import { useRef, useState, type FormEvent } from 'react';
import { Button, Input, Textarea } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import type { ThreadEvent, ThreadSummary } from '../../../lib/transport.ts';
import { fromThread, type ModelChoice } from '../models/choice.ts';
import { ModelButton } from '../models/ModelButton.tsx';
import { useTransportCall } from '../shared/hooks.ts';
import { ContextPicker } from './ContextPicker.tsx';
import type { TaskInput } from './linked.ts';
import { taskChoice, taskSources } from './tasks.ts';
import { useTaskCommand, type Context } from './useTaskCommand.ts';

export interface TaskFormProps {
  context: Context;
  thread: ThreadSummary;
  events?: readonly ThreadEvent[];
  keep: () => void;
  created: (id: string) => void;
  remote?: { scope: string; review: (data: TaskInput, label: string, clear: () => void) => void };
}

export function TaskForm({ context, thread, events, keep, created, remote }: TaskFormProps) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const command = useTaskCommand(context, remote ? 'linked.' + remote.scope : 'new');
  const scope = remote?.scope ?? 'tasks.' + thread.id;
  const [prompt, setPrompt] = useVisitState('prompt', '', scope);
  const input = useRef<HTMLTextAreaElement>(null);
  const [picking, pick] = useState(false);
  const insert = (value: string, selectHint = false) => {
    setPrompt(value);
    keep();
    pick(false);
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el || el.value !== value) return;
      el.focus();
      const from = selectHint && !en ? value.lastIndexOf('\n') + 1 : value.length;
      el.setSelectionRange(from, value.length);
      el.scrollTop = el.scrollHeight;
    });
  };
  const [title, setTitle] = useVisitState('title', '', scope);
  const [choice, choose] = useVisitState<ModelChoice | null>('agent', null, scope);
  const [separate, setSeparate] = useVisitState('separate', false, scope);
  const [folder, setFolder] = useVisitState<'parent' | 'root'>('folder', 'parent', scope);
  const inTree = !remote && thread.workspace === 'worktree' && !!thread.projectId;
  const worktree = separate && thread.projectId ? 'new' : inTree ? folder : 'root';
  const identity = [thread.environmentId, client.session?.id];
  const adapters = useTransportCall('provider.adapters', {}, identity, client.supports('provider.adapters'));
  const profiles = useTransportCall('provider.instances', {}, identity, client.supports('provider.instances'));
  const loading = adapters.loading || profiles.loading;
  const failure = adapters.error || profiles.error;
  const sources = taskSources(adapters.data?.adapters ?? [], profiles.data?.instances ?? [], {
    driverId: thread.driverId, instanceId: thread.provider.instanceId, label: thread.provider.label,
    capabilities: thread.provider.capabilities,
  }, en);
  const { current, model, effort, missing, changed } = taskChoice(sources, fromThread(thread), choice);
  const enabled = !picking && !command.disabled && !failure && !loading && !!current && !missing && !changed && !!prompt.trim();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!current || !enabled) return;
    const params: TaskInput = {
      prompt: prompt.trim(), ...(title.trim() ? { title: title.trim() } : {}),
      driverId: current.driverId, ...(current.instanceId ? { providerInstanceId: current.instanceId } : {}),
      ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      worktree,
    };
    const clear = () => {
      setPrompt('');
      setTitle('');
      choose(null);
      setSeparate(false);
      setFolder('parent');
    };
    if (remote) {
      keep();
      remote.review(params, current.label, clear);
      return;
    }
    const task = await command.run({ method: 'delegation.create', params });
    if (task) { clear(); created(task); }
  };
  return <form className="m-task-create" data-task-create="" onChange={keep} onSubmit={event => void submit(event)}>
    <div className="m-task-brief">
      <h3><Icon name="subtask" size={16} />{en ? 'Delegate a task' : '让子对话独立完成一项任务'}</h3>
      <p>{remote
        ? (en ? 'The target tracks progress and results. Check the status here after it finishes.' : '目标环境跟踪进度和结果，完成后请回到这里核对。')
        : (en ? 'Track progress here while you keep working in the parent. Results come back for review. Include the context it needs.'
          : '主对话可以继续工作。这里能查看进度、停止或重试，完成后结果回到主对话。请写明背景，主对话记录不会自动带入。')}</p>
    </div>
    {!prompt && !picking && <div className="m-task-examples" role="group" aria-label={en ? 'Start from an example' : '用示例起草'}>
      {(en ? [
        ['Investigate', 'Investigate the cause of this issue. Reproduce it and report the cause and a proposed fix. Leave files unchanged.\n\nIssue: '],
        ['Fix and test', 'Fix this issue and add a regression test. Report the changed files and test results.\n\nIssue: '],
        ['Review', 'Review the current changes independently. Report risks, files and line numbers. Leave files unchanged.\n\nFocus: '],
      ] : [
        ['查原因', '复现下面的问题，查明原因并给出修复建议。先不要改文件。\n\n请补充复现步骤和预期行为。'],
        ['修复并测试', '修复下面的问题，补一条回归测试。交付时列出改动文件和测试结果。\n\n请补充复现步骤和预期行为。'],
        ['独立审查', '独立审查当前改动，按影响列出问题、文件和行号。先不要改文件。\n\n请列出你希望优先检查的部分。'],
      ]).map(([label, text]) => <button type="button" key={label} disabled={command.busy} data-task-example="" onClick={() => {
        insert(text!, true);
      }}>{label}</button>)}
    </div>}
    <label>{en ? 'Assignment' : '任务说明'}
      <Textarea ref={input} rows={3} data-task-prompt="" value={prompt} required maxLength={60000} disabled={command.busy}
        placeholder={en ? 'For example, fix the login timeout and report the test results.' : '例如，修复登录超时，补一条回归测试，把测试结果发回来。'}
        onChange={e => setPrompt(e.target.value)} />
    </label>
    {!remote && events?.length && client.supports('thread.history') ?
      picking ? <ContextPicker threadId={thread.id} events={events} prompt={prompt}
        disabled={command.busy || command.unconfirmed} onChange={value => insert(value)}
        onClose={() => { pick(false); input.current?.focus(); }} /> :
      <button type="button" className="m-task-quote" data-task-quote="" disabled={command.busy || command.unconfirmed}
        onClick={() => pick(true)}><Icon name="chat" size={14}/>{en ? 'Quote a parent message' : '引用主对话消息'}</button> : null}
    <label>{en ? 'Task name (optional)' : '任务名称（可选）'}
      <Input data-task-title="" value={title} maxLength={200} disabled={command.busy} onChange={e => setTitle(e.target.value)} />
    </label>
    <div className="m-task-create__choice">
      <span>{en ? 'Agent and model' : '智能体与模型'}</span>
      {loading ? <span role="status">{en ? 'Loading…' : '加载中…'}</span> : failure ?
        <Button type="button" variant="secondary" size="sm" onClick={() => { adapters.reload(); profiles.reload(); }}>
          {en ? 'Reload agents' : '重新加载智能体'}
        </Button> : current ? <ModelButton variant="create" disabled={command.busy} sources={sources}
          current={current} value={{ driverId: current.driverId, instanceId: current.instanceId, model, effort }}
          onPick={selection => { choose(selection); keep(); }} />
          : <span role="status" data-task-eligibility="">{!client.supports('provider.adapters')
            ? (en ? 'This device cannot list agents.' : '此设备无权读取智能体列表。')
            : en ? 'Choose a chat agent that supports supervision and reports when a turn ends. Terminals cannot be delegated to.'
              : '需要能报告回合结束、支持监督模式的对话智能体。终端不能作为委派目标。'}</span>}
    </div>
    {choice && effort && !loading && !failure && <div className="m-task-actions" data-task-choice={effort}>
      <small>{en ? 'Retries keep this effort.' : '重试会沿用此强度'}</small>
      <Button type="button" size="sm" variant="ghost" disabled={command.busy} data-task-default-effort=""
        onClick={() => { choose({ ...choice, effort: undefined }); keep(); }}>
        {en ? 'Use default effort' : '恢复默认强度'}
      </Button>
    </div>}
    {changed && !loading && <p role="alert">{en ? 'The saved model or effort is no longer available. Choose again.'
      : '草稿里的模型或推理强度已不可用，请重新选择。'}</p>}
    {current?.instanceId && !missing && <small>{en ? 'Account · ' : '账号 · '}{current.label}</small>}
    {missing && !loading && <p role="alert">{en ? 'The selected account is unavailable. Choose again.' : '所选账号不可用，请重新选择。'}</p>}
    {inTree ? <label className="m-link-choice">
      {en ? 'Working directory' : '工作目录'}
      <select data-task-location="" value={worktree} disabled={command.busy} onChange={e => {
        const value = e.target.value;
        setSeparate(value === 'new');
        if (value === 'parent' || value === 'root') setFolder(value);
      }}>
        <option value="parent">{en ? 'Share the parent worktree' : '共用主对话工作树'}</option>
        <option value="new">{en ? 'New Git worktree' : '新建独立 Git 工作树'}</option>
        <option value="root">{en ? 'Project root' : '项目根目录'}</option>
      </select>
      {worktree !== 'new' && <small data-task-folder=""><bdi>{client.session ? (worktree === 'parent' ? thread.branch : thread.projectId?.split(/[/\\]/).pop())
          : worktree === 'parent' ? thread.cwd : thread.projectId}</bdi>
        {worktree === 'parent'
          ? (en ? ' · Includes uncommitted changes. Both chats can change these files.' : ' · 包含未提交的改动，两个对话都可修改这些文件。')
          : (en ? ' · Excludes changes in the parent worktree.' : ' · 不含主对话工作树里的改动。')}</small>}
    </label> : thread.projectId && <label className="m-task-check">
      <input type="checkbox" data-task-worktree="" checked={separate} disabled={command.busy}
        onChange={e => setSeparate(e.target.checked)} />
      {en ? 'Use a separate Git worktree' : '使用独立 Git 工作树'}
    </label>}
    <p className="m-task-hint">
      {thread.environmentName} · {thread.projectTitle || (en ? 'Current folder' : '当前目录')}
      {en ? '. A person approves requests in supervised mode.' : '。子任务使用监督模式，审批由人确认。'}
      {worktree === 'new' && (en ? ' A new worktree starts from a commit and shares the host account. Uncommitted code changes stay here.'
        : '新工作树从提交开始，不带入未提交的代码改动，仍共用主机账户。')}
    </p>
    {command.error && <p role="alert">{command.error}</p>}
    <Button type="submit" variant="primary" data-task-submit="" loading={command.busy} disabled={!enabled}>
      <Icon name="branch" />{remote ? (en ? 'Review destination' : '核对委派目标') : (en ? 'Assign task' : '委派任务')}
    </Button>
  </form>;
}
