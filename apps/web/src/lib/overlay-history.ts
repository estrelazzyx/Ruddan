import type { MouseEvent } from 'react';

// 同页弹窗共用浏览器后退/前进的通知。只在使用 pushState/replaceState 时补发一次。
const change = 'marina:overlay';
export function overlayChanged() {
  window.dispatchEvent(new Event(change));
}

export function subscribe(notify: () => void) {
  window.addEventListener('popstate', notify);
  window.addEventListener('hashchange', notify);
  window.addEventListener(change, notify);
  return () => {
    window.removeEventListener('popstate', notify);
    window.removeEventListener('hashchange', notify);
    window.removeEventListener(change, notify);
  };
}

export function pushEntry(state: unknown): boolean {
  try {
    history.pushState(state, '');
    return true;
  } catch {
    // 内嵌浏览器不允许写历史时，仍可使用原生对话框和普通链接。
    return false;
  }
}

export function ordinaryClick(event: MouseEvent<HTMLAnchorElement>) {
  return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
