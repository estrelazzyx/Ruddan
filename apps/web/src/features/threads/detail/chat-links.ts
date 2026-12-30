import { webAddress } from '../../../lib/browser-address.ts';

type WebLink = { href: string; text: string; host?: string };
const candidates = /(?:\[([^\[\]\n]{1,240})\]\()?https?:\/\/[^\s<>"'，。！？；、（）【】「」]+/gi;
const punctuation = /[.,;:!?]+$/;

// 只对明确的网址生成链接。标注文字旁显示目标主机。代码、附件、图片不自动请求。
export function chatLinks(text: string, origin: string): (string | WebLink)[] | null {
  if (text.length > 96 * 1024 || !/https?:\/\//i.test(text)) return null;
  let start = 0;
  const parts: (string | WebLink)[] = [];
  for (const match of text.matchAll(candidates)) {
    const at = match.index!;
    const label = match[1];
    const before = text[at - 1];
    if (before && (label ? before === '!' : /[\w@/]/.test(before))) continue;
    let url = match[0].slice(label ? label.length + 3 : 0).replace(punctuation, '');
    if (url.length > 4097 || /[\u202a-\u202e\u2066-\u2069]/.test(url)) continue;
    if (label && !url.endsWith(')')) continue;
    if (label) url = url.slice(0, -1);
    else {
      const extra = (url.match(/\)/g)?.length ?? 0) - (url.match(/\(/g)?.length ?? 0);
      if (extra > 0 && url.endsWith(')'.repeat(extra))) url = url.slice(0, -extra);
      if (url.endsWith(']') && !url.includes('[')) url = url.slice(0, -1);
    }
    const href = webAddress(url, origin);
    if (!href) continue;
    if (at > start) parts.push(text.slice(start, at));
    parts.push({ text: label || url, href, ...(label && {host: new URL(href).host}) });
    start = at + url.length + (label ? label.length + 4 : 0);
    if (parts.length >= 200) break;
  }
  if (!parts.length) return null;
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}
