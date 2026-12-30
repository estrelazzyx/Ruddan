export interface MentionRange { from: number; to: number; query: string }

/** 只在光标前识别独立的 @ 片段，不改变邮件、路径、标识符或粘贴的正文。 */
export function mentionRange(value: string, start: number, end = start): MentionRange | null {
  if (start !== end || start < 1 || start > value.length) return null;
  const left = value.slice(Math.max(0, start - 204), start);
  const match = /(?:^|[\s，。、！？（(【])[@＠]([^\s@＠，。！？()\[\]{}【】]{0,200})$/u.exec(left);
  if (!match || match[1] === undefined) return null;
  const from = start - match[1].length - 1;
  return { from, to: start, query: match[1] };
}

export function clearMention(text: string, range: MentionRange | null) {
  if (!range) return { value: text, cursor: text.length };
  const before = text.slice(0, range.from);
  const after = text.slice(range.to);
  return { value: before + after, cursor: before.length };
}
