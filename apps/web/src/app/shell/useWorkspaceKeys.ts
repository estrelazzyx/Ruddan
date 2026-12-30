import { useEffect } from 'react';
import { useTransport } from '../transport.tsx';
import { navigate } from '../../lib/router.ts';
import { chord, keyActions, useKeyMap } from '../../lib/keybindings.ts';
import { findMessages } from '../../features/threads/find/target.ts';
import { startChat } from '../../features/threads/new/chat-entry.ts';

function click(selector: string) {
  const control = document.querySelector<HTMLElement>(selector);
  if (!control?.getClientRects().length || control.matches(':disabled')) return false;
  control.click();
  return true;
}

export function useWorkspaceKeys(guest: boolean) {
  const keys = useKeyMap();
  const transport = useTransport();
  useEffect(() => {
    if (guest) return;
    const handle = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || e.keyCode === 229 || !(e.metaKey || e.ctrlKey)) return;
      const key = chord(e);
      if (!key || document.querySelector('dialog[open], [data-recording-key]')) return;
      const action = keyActions.find(item => keys[item] === key);
      if (!action || (action !== 'terminal' && e.target instanceof Element && e.target.closest('.xterm'))) return;
      if (action === 'settings') {
        const search = document.querySelector<HTMLInputElement>('[data-find-settings]');
        if (search) { search.focus(); search.select(); }
        else navigate('/settings?search=1');
      } else if (action === 'sidebar') {
        if (!click('.m-app__top button[aria-expanded]')) return;
      } else if (action === 'terminal') {
        if (!click('[data-workspace-terminal]')) return;
      } else if (action === 'newChat') {
        if (!transport.supports('thread.create') || new URLSearchParams(location.hash.split('?')[1]).has('env')) return;
        startChat();
      } else if (action === 'findMessages') {
        if (!findMessages(e.target instanceof Element ? e.target : null)) return;
      } else if (action === 'model') {
        if (!click('.m-composer [data-model-picker], .m-create__toolbar [data-model-picker]')) return;
      } else if (action === 'details') {
        if (!click('[data-conversation-details]')) return;
      } else if (action === 'compose') {
        const area = document.querySelector<HTMLTextAreaElement>('.m-composer__textarea, .m-create__body textarea');
        if (!area || area.disabled) return;
        area.focus();
      } else if (action === 'board') {
        if (!transport.supports('thread.board')) return;
        navigate('/threads?view=board');
      } else if (action === 'changes') {
        if (!click('.m-thread__actions a[href*="/review/"]')) return;
      } else if (action === 'alerts') navigate('/notifications');
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', handle, true);
    return () => window.removeEventListener('keydown', handle, true);
  }, [guest, keys, transport]);
}
