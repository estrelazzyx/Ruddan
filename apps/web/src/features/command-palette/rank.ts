/**
 * 命令面板的搜索与排序（FR-OPS-03）。纯函数，不碰界面，可以直接用 node:test 测。
 * 中英文都能搜：名字开头的最前，其次是名字里有的、词的开头、关键字里有的，最后是按顺序对得上的。
 *
 * 相对路径 import 一律带扩展名。
 */

export interface Searchable {
  label: string;
  /** 帮助搜到它的词：别名、另一种语言的说法。 */
  keywords?: string;
}

const fold = (value: string): string => value.toLowerCase().trim();

/** 输入的字母按顺序在名字里都找得到就算对得上；越紧凑越靠前。单个字母不算，太容易误中。 */
function subsequenceScore(text: string, needle: string): number | null {
  if (needle.length < 2) return null;
  let position = 0;
  let gaps = 0;
  for (const char of needle) {
    const found = text.indexOf(char, position);
    if (found === -1) return null;
    if (found > position) gaps += 1;
    position = found + 1;
  }
  return 400 - Math.min(300, gaps * 10);
}

function scoreOf(label: string, keywords: string, needle: string): number | null {
  // 单个英文字母只按“开头”算：按“包含”算的话一个字母能命中一大片。
  if (needle.length === 1 && /^[\x20-\x7e]+$/.test(needle)) {
    if (label.startsWith(needle)) return 900;
    if (label.split(/\s+/).some((word) => word.startsWith(needle))) return 700;
    if (keywords.split(/[\s,，、]+/).some((word) => word.startsWith(needle))) return 600;
    return null;
  }
  if (label === needle) return 1000;
  if (label.startsWith(needle)) return 900;
  if (label.includes(needle)) return 800;
  // 词的开头：英文按空格分词，中文标签里没有空格时上面一条已经算上了。
  if (label.split(/\s+/).some((word) => word.startsWith(needle))) return 700;
  if (keywords !== '' && keywords.split(/[\s,，、]+/).some((word) => word.startsWith(needle))) return 600;
  if (keywords !== '' && keywords.includes(needle)) return 500;
  // 名字和关键字合在一起按顺序找（标签是中文时，靠关键字里的英文对上）。
  return subsequenceScore(keywords === '' ? label : `${label} ${keywords}`, needle);
}

/** 没有输入时原样返回；有输入时只留对得上的，按贴合程度排，同样贴合的保持原来的先后。 */
export function rankByQuery<T extends Searchable>(items: readonly T[], query: string, mode: 'fuzzy' | 'literal' = 'fuzzy'): T[] {
  const needle = fold(query);
  if (needle === '') return [...items];
  const ranked: { item: T; score: number; index: number }[] = [];
  items.forEach((item, index) => {
    const score = scoreOf(fold(item.label), fold(item.keywords ?? ''), needle);
    if (score !== null && (mode !== 'literal' || score >= 500)) ranked.push({ item, score, index });
  });
  return ranked.sort((a, b) => b.score - a.score || a.index - b.index).map((entry) => entry.item);
}
