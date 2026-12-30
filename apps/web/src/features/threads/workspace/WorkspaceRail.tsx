import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { TerminalSession, ThreadSummary, Transport } from '../../../lib/transport.ts';
import { OpenPalette } from '../../command-palette/Entry.tsx';
import { Icon, type Glyph } from '../../../app/shell/Icon.tsx';
import { navigate, useLocation } from '../../../lib/router.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useLazyComponent } from '../../../lib/useLazyComponent.ts';
import './WorkspaceRail.css';

export type Tool = 'browser' | 'files' | 'diff' | 'pr' | 'side';
export type Pane = Tool | TerminalSession | 'tasks';
export type Target = { tool: Pane; label: string; icon: Glyph; purpose?: string };
type Selected = {
  threadId: string; transport: Transport; scope: string; tool: Pane | null; value?: string;
};

export function useWorkspacePanel(transport: Transport, threadId: string) {
  const { path, query } = useLocation();
  const side = !query.has('child') && query.get('side');
  const [choice, setChoice] = useState<Selected>();
  const toolbar = useRef<HTMLElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const terminalButton = useRef<HTMLButtonElement>(null);
  const session = transport.session;
  const scope = JSON.stringify([session?.id, session?.guestThreadId, session && [...session.scopes].sort()]);
  const valid = choice?.threadId === threadId && choice.transport === transport && choice.scope === scope;
  // 侧聊单独打开再返回时恢复分栏。浏览器地址、文件内容和终端不随历史自动打开。
  const [split, remember] = useVisitState('sidePane', false, threadId + '.' + scope);
  const open = (tool: Pane | null, value?: string) => {
    if (side) {
      const rest = new URLSearchParams(query);
      rest.delete('side');
      navigate(path + (rest.size ? '?' + rest : ''), { replace: true });
    }
    remember(tool === 'side');
    setChoice({ threadId, transport, scope, tool, value });
  };
  const panel = { threadId, transport, scope, tool: 'side' as const, value: undefined };
  const selected = side ? panel : valid ? choice : split ? panel : undefined;
  // 关闭再重新授权也不得恢复旧的文件预览和用户 Shell。
  useEffect(() => { if (choice && !valid) setChoice(undefined); }, [choice, valid]);
  return { selected, side: side || undefined, open, toolbar, button, terminalButton, scope };
}

export function toolList(transport: Transport, thread: ThreadSummary | null, removed: boolean, en: boolean) {
  const list: Target[] = [];
  if (!thread || transport.session?.kind === 'guest') return list;
  list.push({ tool: 'browser', icon: 'globe', label: en ? 'Browser' : '浏览器' });
  if (!removed && transport.supportsTerminal('user'))
    list.push({ tool: 'user', icon: 'terminal', label: en ? 'Terminal' : '终端' });
  if (!removed && transport.supports('workspace.files') && transport.supports('workspace.preview'))
    list.push({ tool: 'files', icon: 'folder', label: en ? 'Files' : '文件' });
  if (!removed && transport.supports('change.get')) list.push({ tool: 'diff', icon: 'review', label: en ? 'Diff' : '差异' });
  if (transport.kind === 'live' && transport.supports('thread.get'))
    list.push({ tool: 'pr', icon: 'branch', label: 'PR' });

  if (!removed && !thread.sideOf && !thread.delegatedFrom && transport.supports('thread.sideChats') &&
      thread.provider.capabilities.output === 'structured')
    list.push({ tool: 'side', icon: 'asideChat', label: en ? 'Side chat' : '侧边聊天',
      purpose: en ? 'Ask a question, quote a reply' : '临时提问，按需引用' });
  if (transport.kind === 'live' && transport.supports('delegation.list'))
    list.push({ tool: 'tasks', icon: 'subtask', label: thread.delegatedFrom ? en ? 'Task' : '所属任务' : en ? 'Child chats' : '子对话',
      purpose: thread.delegatedFrom ? en ? 'View parent messages and report back' : '查看主对话消息，回报进度'
        : en ? 'Delegate work and track results' : '派任务，收结果' });
  return list;
}

interface BarProps {
  tools: Target[];
  desktop: boolean;
  phone: boolean;
  active: Pane | null;
  state: ReturnType<typeof useWorkspacePanel>;
  terminal: ReactNode;
}

export function WorkspaceRail({ tools, desktop, phone, active, state, terminal }: BarProps) {
  const search = useContext(OpenPalette);
  const en = useLocale() === 'en';
  const [opened, show] = useState(false);
  const title = en ? 'Workspace tools' : '工作区工具';
  const { button, toolbar } = state;
  useEffect(() => {
    if (!opened) return;
    const outside = (e: Event) => {
      if (e.target instanceof Node && !button.current?.contains(e.target) && !toolbar.current?.contains(e.target)) show(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      show(false);
      button.current?.focus();
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('focusin', outside);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('focusin', outside);
      window.removeEventListener('keydown', escape, true);
    };
  }, [opened, button, toolbar]);
  if (!tools.length) return null;
  return <>
    {!desktop && <button type="button" ref={button} className="m-icon-button" data-workspace-menu="" title={title}
      aria-label={title} aria-expanded={opened} onClick={() => show(!opened)}><Icon name="tools" />
      <span className="m-thread__caption" aria-hidden="true">{en ? 'Tools' : '工具'}</span></button>}
    {(desktop || opened) && <nav ref={toolbar} aria-label={title} data-workspace-rail=""
      className={desktop ? 'm-thread__actions m-workspace-rail' : 'm-workspace-rail m-workspace-rail--floating'}>
      {phone && search && <button type="button" data-chat-find="" aria-label={en ? 'Quick find' : '快找'}
        title={en ? 'Quick find' : '快找'} onClick={() => {
        show(false);
        button.current?.focus({ preventScroll: true });
        search();
      }}><Icon name="search" size={17} /><span>{en ? 'Quick find' : '快找'}</span></button>}
      {tools.map(({ tool, label, icon, purpose }) => tool === 'user' ? (desktop ? terminal : null) :
        <button type="button" key={tool} title={purpose ? label + ' · ' + purpose : label} aria-label={label} aria-pressed={tool === active}
          data-workspace-tool={tool} data-thread-files={tool === 'files' ? '' : undefined}
          onClick={() => {
            show(false);
            if (!desktop) button.current?.focus({ preventScroll: true });
            state.open(active === tool ? null : tool);
          }}><Icon name={icon} size={17} /><span>{label}</span></button>)}
    </nav>}
  </>;
}

const load = () => import('./ToolContent.tsx').then(m => m.ToolContent);
export function PanelContent(props: { tool: Tool; thread: ThreadSummary; value?: string; linkedSide?: string; unpin?: () => void; close: () => void; delegate?: () => void }) {
  const { Component, failed, retry } = useLazyComponent(load);
  const en = useLocale() === 'en';
  if (Component) return <Component {...props} />;
  return failed ? <button className="m-action-link" onClick={retry}>{en ? 'Retry loading tool' : '重新加载工具'}</button>
    : <p role="status">{en ? 'Loading…' : '加载中…'}</p>;
}
