import type { MouseEvent } from 'react';
import { ordinaryClick } from './overlay-history.ts';

/** 原页面的筛选和选中项只保存在该次访问中。复制地址或重新加载后仍可返回相应目录。 */
export function openListedThread(event: MouseEvent<HTMLAnchorElement>): boolean {
  if (!ordinaryClick(event)) return false;
  try {
    history.pushState({ threadOrigin: performance.timeOrigin }, '', event.currentTarget.href);
    event.preventDefault();
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return true;
  } catch { return false; } // 不允许写入历史的容器交给普通链接。
}

export function backToList(event: MouseEvent<HTMLAnchorElement>) {
  if (history.state?.threadOrigin !== performance.timeOrigin || !ordinaryClick(event)) return;
  event.preventDefault();
  history.back();
}
