import { useState, type ReactNode } from 'react';
import type { PermissionMode, ThreadSummary } from '@marina/contracts';
import { Sheet, useToast } from '@marina/ui';
import { useLocale, useT } from '../../../lib/i18n/index.ts';
import { AgentMark, Icon } from '../../../app/shell/Icon.tsx';
import { driverName, modelName, effortName } from '../models/choice.ts';
import { ModeSelect } from '../shared/components.tsx';
import { useMediaQuery } from '../shared/hooks.ts';
import { sharedMessages } from '../shared/messages.ts';

export function useInspector() {
  const wide = useMediaQuery('(min-width: 920px)');
  const [docked, setDocked] = useState(() => {
    try { return localStorage.getItem('marina.inspector') !== '0'; } catch { return true; }
  });
  const [sheet, setSheet] = useState(false);
  const open = wide ? docked : sheet;
  const toggle = () => {
    if (!wide) { setSheet(!open); return; }
    setSheet(false);
    setDocked(!open);
    try { localStorage.setItem('marina.inspector', open ? '0' : '1'); } catch { /* 只在当前页生效。 */ }
  };
  return { open, wide, toggle, close: () => setSheet(false) };
}

interface InspectorProps {
  panel: ReturnType<typeof useInspector>;
  thread: ThreadSummary;
  reported?: string;
  openTasks?: () => void;
  modeDisabled: boolean;
  setMode: (next: PermissionMode) => void;
  children?: ReactNode;
}

export function ThreadInspector({ panel, thread, reported, openTasks, modeDisabled, setMode, children }: InspectorProps) {
  const t = useT();
  const en = useLocale() === 'en';
  const { toast } = useToast();
  const path = thread.cwd;
  const details = en ? 'Thread details' : '对话详情';
  const terminal = thread.provider.capabilities.output === 'terminal';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      toast({ title: en ? 'Path copied' : '已复制工作目录', tone: 'info' });
    } catch {
      toast({ title: en ? 'Could not copy. Select the path to copy it.' : '复制失败，请选中路径后复制', tone: 'warning' });
    }
  };
  const content = <div className="m-thread__meta m-inspector__body">
    {openTasks && <div className="m-inspector__section">
      <button className="m-inspector__copy" type="button" data-tasks-open="" aria-haspopup={panel.wide ? undefined : 'dialog'} onClick={openTasks}>
        <Icon name="branch" />{en ? 'Subchats & delegation' : '子对话与任务委派'}<Icon name="right" size={14} />
      </button>
    </div>}
    <div className="m-inspector__section">
      <h2>{en ? 'Workspace' : '工作区'}</h2>
      <div className="m-inspector__row" title={thread.environmentName}>
        <Icon name="monitor" /><span>{thread.environmentName}</span>
      </div>
      <details>
        <summary><Icon name="folder" /><span>{thread.projectTitle || (en ? 'Working directory' : '工作目录')}</span><Icon name="down" size={14} /></summary>
        <code dir="auto">{path}</code>
        <button className="m-inspector__copy" type="button" onClick={() => void copy()}>
          <Icon name="copy" size={14} />{en ? 'Copy working directory' : '复制工作目录'}
        </button>
      </details>
      <div className="m-inspector__row">
        <Icon name="branch" /><span title={thread.branch || undefined}>{thread.branch ||
          t(sharedMessages, thread.workspace === 'worktree' ? 'workspaceWorktree' : 'workspaceRoot')}</span>
      </div>
    </div>
    <div className="m-inspector__section">
      <h2>{terminal ? (en ? 'Session type' : '会话类型') : (en ? 'Agent & permissions' : '智能体与权限')}</h2>
      <div className="m-inspector__row"><AgentMark id={thread.driverId} />
        <span title={thread.provider.label}>{thread.provider.instanceId ? thread.provider.label : driverName(thread.driverId, en)}</span>
        {thread.sessionAlive && <i className="m-inspector__live" title={en ? 'Session connected' : '会话已连接'} />}
      </div>
      {reported && reported !== thread.model &&
        <div className="m-inspector__model" title={reported}>{en ? 'Last turn · ' : '上轮实际 · '}{modelName(reported)}</div>}
      {(thread.model || thread.effort) && <div className="m-inspector__model" title={thread.model ?? undefined}>
        {thread.model ? modelName(thread.model) : (en ? 'Default model' : '默认模型')}
        {thread.effort ? ' · ' + effortName(thread.effort, en, thread.driverId) : ''}</div>}
      {thread.provider.capabilities.permissionModes.length > 0 && <div className="m-inspector__row">
        <Icon name="lock" />
        <ModeSelect value={thread.mode} capabilities={thread.provider.capabilities} disabled={modeDisabled} onChange={setMode} />
      </div>}
    </div>
    <div className="m-inspector__section m-inspector__actions">
      {children}
    </div>
  </div>;
  return panel.wide ? <aside hidden={!panel.open} aria-label={details} className="m-inspector">{content}</aside>
    : <Sheet side="bottom" open={panel.open} onClose={panel.close} title={details} className="m-inspector-sheet"
      headerAction={<button className="m-icon-button" type="button" aria-label={en ? 'Close' : '关闭'} onClick={panel.close}>
        <Icon name="close" /></button>}>{content}</Sheet>;
}
