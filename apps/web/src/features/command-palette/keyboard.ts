/** FR-OPS-03、FR-I18N-02。只处理命令搜索框内的按键。 */
interface Key {
  key: string;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
  repeat?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

type Move = 'next' | 'previous' | 'first' | 'last';
export function paletteAction(event: Key, composing: boolean, query: string, apple: boolean): Move | 'run' | 'ime' | 'ignore' | null {
  // 有些输入法会先触发 compositionend，再送出 keyCode 为 229 的确认键。
  if (composing || event.isComposing || event.keyCode === 229) return 'ime';
  if (event.defaultPrevented || event.altKey || event.shiftKey || event.metaKey) return null;
  if (event.ctrlKey) {
    // 非 Apple 平台保留浏览器新建窗口和打印的快捷键。
    if (apple && event.key.toLowerCase() === 'n') return 'next';
    if (apple && event.key.toLowerCase() === 'p') return 'previous';
    return null;
  }
  switch (event.key) {
    case 'ArrowDown': return 'next';
    case 'ArrowUp': return 'previous';
    // 有输入时让 Home 和 End 移动文本光标。
    case 'Home': return query.length ? null : 'first';
    case 'End': return query.length ? null : 'last';
    case 'Enter': return event.repeat ? 'ignore' : 'run';
    default: return null;
  }
}

export function activeIndex(items: readonly { id: string }[], selected: string | null) {
  if (!items.length) return -1;
  return selected === null ? 0 : Math.max(0, items.findIndex(item => item.id === selected));
}

export function moveIndex(index: number, count: number, direction: Move) {
  if (!count) return -1;
  if (direction === 'first') return 0;
  if (direction === 'last') return count - 1;
  return (index + (direction === 'next' ? 1 : -1) + count) % count;
}

/** 排序完成后才限制线程数量，避免把最佳匹配或其他命令截掉。 */
export function visibleCommands<T extends { group: string }>(ranked: readonly T[], limit = 20) {
  let threads = 0;
  return ranked.filter(item => item.group !== 'thread' || ++threads <= limit);
}
