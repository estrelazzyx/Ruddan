import { useEffect, useState } from 'react';
import { navigate, useLocation } from './router.ts';

/** 一次性控件定位和持久分区分别编码，便于后退、前进和刷新。 */
export function sectionKey(section: string | null): string {
  if (section === 'quiet' || section === 'shortcut') return 'device';
  if (section === 'cleanup') return 'environment';
  return section ?? '';
}

// 异步分区加载时，用户可能已在顶部的搜索框中输入了新关键词。
export function settingsSearchActive() {
  return document.activeElement?.matches('[data-find-settings]') === true;
}

/** 仅定位。运行诊断、读取日志、导出等操作仍需用户明确触发。 */
export function useSectionFocus<T extends HTMLElement>(section: string) {
  const { path, query } = useLocation();
  const [element, attach] = useState<T | null>(null);
  const requested = query.get('section') === section;
  useEffect(() => {
    if (!requested || !element) return;
    const hash = window.location.hash;
    // 等打开面板的 dialog 关闭、路由切换的滚动复位完成，再把焦点交给真实控件。
    const frame = requestAnimationFrame(() => {
      if (!element.isConnected || window.location.hash !== hash || document.querySelector('dialog[open]')) return;
      if (!settingsSearchActive()) {
        element.focus({ preventScroll: true });
        element.scrollIntoView({ block: element.matches('h2[data-section]') ? 'start' : 'center' });
      }
      const rest = new URLSearchParams(query);
      rest.delete('section');
      if (path === '/settings' || path === '/diagnostics') rest.set('panel', sectionKey(section));
      // 消费一次性定位参数，同一命令可以再次执行，重连时不会意外抢焦点。
      navigate(path + (rest.size ? '?' + rest.toString() : ''), { replace: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [requested, path, query, element, section]);
  return attach;
}
