/**
 * 只处理聊天里常见的排版。所有内容最终作为 React 文本节点展示。
 * 未闭合的代码围栏可随着下一批增量补齐，不生成 HTML 或载入远程资源。
 */
export type TextPart =
  | { kind: 'paragraph' | 'quote'; text: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'code'; language: string; text: string }
  | { kind: 'list'; start?: number; items: string[] };
export type InlinePart = { kind: 'strong' | 'code' | 'text'; text: string };

const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const heading = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/;
const bullet = /^ {0,3}(?:[-+*]|(\d{1,8})[.)])[ \t]+(\S.*)$/;
const quote = /^ {0,3}>[ \t]?(.*)$/;
const markup = /(?:^|\n) {0,3}(?:#{1,6}\s|~{3}|>|(?:[\-*+]|\d{1,8}[.)])\s)|`|\*\*/;
const special = /`([^`\r\n]+)`|\*\*([^*\r\n]+)\*\*/g;

export function inlineParts(text: string): InlinePart[] {
  const parts: InlinePart[] = [];
  let at = 0;
  for (const match of text.matchAll(special)) {
    if (match.index! > at) parts.push({ kind: 'text', text: text.slice(at, match.index) });
    parts.push(match[1] != null ? { kind: 'code', text: match[1] } : { kind: 'strong', text: match[2]! });
    at = match.index! + match[0].length;
  }
  if (at < text.length) parts.push({ kind: 'text', text: text.slice(at) });
  return parts;
}

/** 普通增量消息和特别大的日志保留原文，避免逐行生成 DOM。 */
export function messageParts(text: string): TextPart[] | null {
  if (text.length > 96 * 1024 || !markup.test(text)) return null;
  const lines = text.split(/\r?\n/);
  if (lines.length > 4096) return null;
  const parts: TextPart[] = [];
  let paragraph: string[] = [];
  function flush(): void {
    if (paragraph.length) parts.push({ kind: 'paragraph', text: paragraph.join('\n') });
    paragraph = [];
  }
  let list: Extract<TextPart, { kind: 'list' }> | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const row = bullet.exec(line);
    if (row) {
      flush();
      const start = row[1] == null ? undefined : Number(row[1]);
      if (!list || (list.start == null) !== (start == null)) {
        list = { kind: 'list', start, items: [] };
        parts.push(list);
      }
      list.items.push(row[2]!);
      continue;
    }
    list = undefined;
    const block = fence.exec(line);
    if (block) {
      flush();
      const mark = block[1]!;
      const language = block[2]!.trim().split(/\s/, 1)[0]!.slice(0, 40);
      const from = ++i;
      for (; i < lines.length; i++) {
        const close = fence.exec(lines[i]!);
        if (close && close[1]!.startsWith(mark) && close[2]!.trim() === '') break;
      }
      parts.push({ kind: 'code', language, text: lines.slice(from, i).join('\n') });
      continue;
    }
    const title = heading.exec(line);
    const note = quote.exec(line);
    if (title || note || !line.trim()) {
      flush();
      if (title) parts.push({ kind: 'heading', level: title[1]!.length, text: title[2]! });
      if (note) parts.push({ kind: 'quote', text: note[1]! });
    } else paragraph.push(line);
  }
  flush();
  return parts;
}
