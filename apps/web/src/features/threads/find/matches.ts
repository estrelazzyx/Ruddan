// 按渲染出的可读段落匹配，包括代码与行内格式。匹配不跨消息、工具、附件或操作按钮。
export const messageSegments = [
  '.m-msg--user > p', '.m-related__mine',
  '.m-msg--agent > :is(p,blockquote,.m-reply-title)', '.m-msg--agent li', '.m-msg--agent pre > code',
].join(',');

export function occurrences(source: string, query: string): number[] {
  if (!query || !source) return [];
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return Array.from(source.matchAll(new RegExp(escaped, 'giu')), row => row.index);
}

export function moveMatch(count: number, current: number, step: -1 | 1) {
  if (!count) return -1;
  return (current + step + count) % count;
}

export interface Match {
  element: HTMLElement;
  at: number;
  length: number;
}

export function matches(root: HTMLElement, word: string) {
  const result: Match[] = [];
  if (!word.trim()) return result;
  const needle = word.trim();
  for (const element of root.querySelectorAll<HTMLElement>(messageSegments)) {
    for (const at of occurrences(element.textContent ?? '', needle)) {
      result.push({ element, at, length: needle.length });
    }
  }
  return result;
}

export function rangeFor(hit: Match) {
  const cursor = document.createTreeWalker(hit.element, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  let started = false;
  for (let n = cursor.nextNode(); n; n = cursor.nextNode()) {
    const next = offset + (n.nodeValue?.length ?? 0);
    if (!started && next > hit.at) {
      range.setStart(n, hit.at - offset);
      started = true;
    }
    if (started && next >= hit.at + hit.length) {
      range.setEnd(n, hit.at + hit.length - offset);
      return range;
    }
    offset = next;
  }
  return null;
}
