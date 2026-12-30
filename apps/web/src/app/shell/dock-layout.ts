import { createContext, useContext, useLayoutEffect, useState } from 'react';
import { useMediaQuery } from '../../features/threads/shared/hooks.ts';

export const DockLayout = createContext<(compact: boolean) => void>(() => {});
export const useDesktopTools = () => useMediaQuery('(pointer: fine), (min-width: 920px)');

// 打开工具时给两个工作区留出实际操作空间，不覆盖用户原来的项目栏设置。
export function useDockLayout(open: boolean) {
  const notify = useContext(DockLayout);
  const tight = useMediaQuery('(min-width: 640px) and (max-width: 1049px)');
  useLayoutEffect(() => {
    if (!open || !tight) return;
    notify(true);
    return () => notify(false);
  }, [notify, open, tight]);
}

export function useProjectLayout(path: string) {
  const [compact, notify] = useState(false);
  const [peek, show] = useState(false);
  useLayoutEffect(() => { show(false); }, [path, compact]);
  useLayoutEffect(() => {
    if (!peek) return;
    const outside = (e: Event) => {
      if (e.target instanceof Element && !e.target.closest('.m-app__nav')) show(false);
    };
    const close = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open], .m-app__nav details[open]')) return;
      show(false);
      document.querySelector<HTMLElement>('.m-app__top button[aria-expanded]')?.focus();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', close);
    };
  }, [peek]);
  return { compact, peek, notify, toggle: () => show(p => !p) };
}
