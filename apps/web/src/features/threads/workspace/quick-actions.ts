import { findMessages } from '../find/target.ts';
import type { Transport } from '../../../lib/transport.ts';
import type { Pane, Target } from './WorkspaceRail.tsx';

type Entry = Pick<Target, 'label' | 'purpose'> & { tool: Pane | 'race' | 'find' };
interface Available {
  transport: Transport;
  threadId: string;
  scope: string;
  tools: Entry[];
  open: (tool: Pane) => void;
  race?: () => void;
}

// 手机工具菜单收起时也可查找。快找只保存面板名，不保留对话、文件或草稿。
const mounted = new WeakMap<HTMLElement, Available>();
export function registerWorkspace(value: Available) {
  let current: HTMLElement | null;
  return (node: HTMLElement | null) => {
    if (current) mounted.delete(current);
    current = node;
    if (node && value.tools.length) mounted.set(node, value);
  };
}

export function workspaceEntries(en: boolean) {
  const element = document.querySelector<HTMLElement>('.m-app__main .m-page.m-thread');
  if (!element?.getClientRects().length) return [];
  const source = mounted.get(element);
  if (!source) return [];
  const { threadId, transport, scope } = source;
  const entries: Entry[] = [...source.tools];
  if (element.querySelector('.m-transcript')?.getClientRects().length) entries.push({
    tool: 'find', label: en ? 'Find in this chat' : '查找当前对话',
    purpose: en ? 'Search messages, plans and code' : '按正文查找消息、计划和代码',
  });
  if (source.race) entries.push({
    tool: 'race', label: en ? 'Compare solutions' : '多方案竞速',
    purpose: en ? 'Compare worktrees, choose one result' : '对照多份改动，选出一个方案',
  });
  return entries.map(({ tool, label, purpose }) => ({
    tool, label, purpose,
    run: () => requestAnimationFrame(() => {
      // 等快找关闭再读取当前授权。不能用打开快找时的回调操作另一对话。
      const target = mounted.get(element);
      if (!element.isConnected || !element.getClientRects().length || document.querySelector('dialog[open]') ||
          !target || target.transport !== transport || target.threadId !== threadId || target.scope !== scope) return;
      if (tool === 'find') findMessages(element);
      else if (tool === 'race') target.race?.();
      else if (target.tools.some(item => item.tool === tool)) target.open(tool);
    }),
  }));
}
