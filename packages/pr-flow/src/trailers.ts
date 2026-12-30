/**
 * 合并时的署名尾注（FR-GIT-09）。
 *
 * 智能体替人干活时，会在提交说明的末尾留下自己的署名（Co-authored-by 之类）。这里提供一个配置项：
 * 开了，合并时把认得出是智能体的尾注去掉；人类的共同作者原样保留，认不出的也保留。
 * 只处理文本：不读仓库、不调平台的接口。合并本身，以及「只能由人发起、分支头没动」，见 merge.ts。
 *
 * 怎么认：只看 Co-authored-by 这一种尾注，而且只看它里面的邮箱是不是登记过的智能体身份。
 * 名字不算数——同一个工具在不同版本里署的名字不一样，人也可能叫这个名字。
 */
import { PrFlowError } from './errors.ts';

/** 配置项：合并时怎么处理智能体的署名尾注。 */
export type AgentTrailerPolicy = 'keep' | 'strip';

/** 默认不动提交说明。去掉智能体的署名，也是「要不要留下这段披露」的取舍，由用户自己打开。 */
export const DEFAULT_AGENT_TRAILER_POLICY: AgentTrailerPolicy = 'keep';

/**
 * 默认认作智能体的邮箱。核对到什么程度，如实写在这里（2026-12-13）：
 * - `noreply@anthropic.com`：Claude Code 的提交署名用的邮箱。查到的是一篇公开文章里的例子，没有翻到官方文档的那一页。
 * - `*+copilot[bot]@users.noreply.github.com`：GitHub 上 Copilot 编码智能体提交署名的形状，出自同一篇文章；
 *   文章提醒前面的数字编号在不同产品与批次里不一样，所以用通配符，不写死。
 * - `noreply@openai.com`：Codex 的提交署名，凭记忆，没有查到出处。
 *
 * 这是设置的默认值，不是判定规则的一部分：用户在设置里加了、减了，以设置为准。
 */
export const DEFAULT_AGENT_IDENTITIES: readonly string[] = [
  'noreply@anthropic.com',
  '*+copilot[bot]@users.noreply.github.com',
  'noreply@openai.com',
];

export interface TrailerOptions {
  /** 登记为智能体的身份：邮箱地址，可以带 `*` 通配；不分大小写。 */
  agentIdentities: readonly string[];
}

export interface CommitTrailer {
  /** 尾注的键，原样（例如 Co-authored-by）。 */
  key: string;
  /** 去掉键与分隔符之后的值，去掉首尾空白；折行的续行并在里面。 */
  value: string;
  /** 整条尾注的原文，续行也在里面。 */
  raw: string;
}

/** 一条提交说明拆开：标题、正文、末尾的尾注块。 */
export interface MessageParts {
  subject: string;
  /** 正文，不含标题和尾注块；去掉首尾的空白行。 */
  body: string;
  trailers: CommitTrailer[];
}

export interface TrailerResult {
  text: string;
  /** 去掉的尾注。 */
  removed: CommitTrailer[];
  /** 留下的尾注：人类的共同作者、签署等。 */
  kept: CommitTrailer[];
}

const TRAILER = /^([A-Za-z0-9][A-Za-z0-9_-]*)[ \t]*[:=][ \t]*(\S.*)$/;
const ANGLE = /<([^<>]+)>/;
const BARE_EMAIL = /(?:^|\s)([^\s<>(),;:@]+@[^\s<>(),;:@]+\.[A-Za-z]{2,})$/;

function keyOf(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function emailOf(value: string): string | null {
  // 一条尾注中可能同时列了多个作者，无法安全拆分时整条保留。
  if (value.indexOf('@') < 0 || value.indexOf('@') !== value.lastIndexOf('@')) return null;
  const found = ANGLE.exec(value)?.[1] ?? BARE_EMAIL.exec(value)?.[1];
  return found === undefined ? null : found.trim().toLowerCase();
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 登记的身份：不带 `*` 的按整个邮箱比，带的按通配符比。 */
function identityMatcher(identities: readonly string[]): (email: string) => boolean {
  const exact = new Set<string>();
  const patterns: RegExp[] = [];
  for (const identity of identities) {
    const value = identity.trim().toLowerCase();
    if (value.length === 0) continue;
    if (value.includes('*')) patterns.push(new RegExp(`^${value.split('*').map(escapeRegex).join('.*')}$`));
    else exact.add(value);
  }
  return (email) => exact.has(email) || patterns.some((pattern) => pattern.test(email));
}

function assertPolicy(policy: AgentTrailerPolicy): void {
  if (policy !== 'keep' && policy !== 'strip') throw new PrFlowError('bad-policy', `署名尾注的配置项只能是 keep 或 strip：${String(policy)}`);
}

interface TrailerBlock {
  trailers: CommitTrailer[];
  /** 段落里哪些行属于尾注（含续行）。 */
  consumed: Set<number>;
}

/**
 * 认不认得出末尾这一段是尾注块，与 git 的认法一致：整段都是尾注；
 * 或者里面有签署（Signed-off-by），并且至少四分之一是尾注。不是尾注的行留在正文里。
 */
function parseBlock(paragraph: readonly string[]): TrailerBlock | null {
  const trailers: CommitTrailer[] = [];
  const consumed = new Set<number>();
  paragraph.forEach((line, index) => {
    const match = TRAILER.exec(line);
    if (match !== null) {
      consumed.add(index);
      trailers.push({ key: match[1] ?? '', value: (match[2] ?? '').trim(), raw: line });
      return;
    }
    // 续行：以空白开头、紧接在尾注或它的续行后面。
    if (/^[ \t]/.test(line) && consumed.has(index - 1)) {
      const last = trailers[trailers.length - 1];
      if (last === undefined) return;
      last.value = `${last.value} ${line.trim()}`;
      last.raw = `${last.raw}\n${line}`;
      consumed.add(index);
    }
  });
  if (trailers.length === 0) return null;
  const complete = consumed.size === paragraph.length;
  const signedOff = trailers.some((trailer) => keyOf(trailer.key) === 'signedoffby');
  return complete || (signedOff && trailers.length * 4 >= paragraph.length) ? { trailers, consumed } : null;
}

function blank(line: string): boolean {
  return line.trim().length === 0;
}

/** 把一条提交说明拆成标题、正文和尾注块。换行符一律按 LF 输出。 */
export function splitTrailers(message: string): MessageParts {
  const lines = message.replace(/\r\n?/g, '\n').split('\n');
  const subject = (lines[0] ?? '').trim();
  const rest = lines.slice(1);
  while (rest.length > 0 && blank(rest[0] ?? '')) rest.shift();
  while (rest.length > 0 && blank(rest[rest.length - 1] ?? '')) rest.pop();
  // 最后一个段落从哪里开始。
  let start = rest.length;
  while (start > 0 && !blank(rest[start - 1] ?? '')) start -= 1;
  const block = parseBlock(rest.slice(start));
  if (block === null) return { subject, body: rest.join('\n'), trailers: [] };
  const bodyLines = rest.slice(0, start);
  rest.slice(start).forEach((line, index) => {
    if (!block.consumed.has(index)) bodyLines.push(line);
  });
  // 正文与尾注之间的空行是分隔用的，不留在正文末尾。
  while (bodyLines.length > 0 && blank(bodyLines[bodyLines.length - 1] ?? '')) bodyLines.pop();
  return { subject, body: bodyLines.join('\n'), trailers: block.trailers };
}

/** 这条尾注是不是登记过的智能体的共同署名。 */
export function isAgentTrailer(trailer: CommitTrailer, options: TrailerOptions): boolean {
  if (keyOf(trailer.key) !== 'coauthoredby') return false;
  const email = emailOf(trailer.value);
  return email !== null && identityMatcher(options.agentIdentities)(email);
}

function join(subject: string, body: string, trailers: string): string {
  return [subject, body, trailers].filter((part) => part.length > 0).join('\n\n');
}

/** 去掉认得出是智能体的尾注。没有要去掉的时原样返回，一个字符都不动。 */
export function stripAgentTrailers(message: string, options: TrailerOptions): TrailerResult {
  const parts = splitTrailers(message);
  const removed = parts.trailers.filter((trailer) => isAgentTrailer(trailer, options));
  if (removed.length === 0) return { text: message, removed: [], kept: parts.trailers };
  const kept = parts.trailers.filter((trailer) => !removed.includes(trailer));
  return { text: join(parts.subject, parts.body, kept.map((trailer) => trailer.raw).join('\n')), removed, kept };
}

/** 配置项在这里落地：keep 原样返回，strip 才去掉。合并时拿平台给的、或自己拼好的提交说明过一遍。 */
export function cleanMergeMessage(message: string, policy: AgentTrailerPolicy, options: TrailerOptions): TrailerResult {
  assertPolicy(policy);
  return policy === 'keep' ? { text: message, removed: [], kept: [] } : stripAgentTrailers(message, options);
}

export interface SquashInput {
  /** PR 里各个提交的说明，从旧到新。 */
  commits: readonly string[];
  /** 合并提交的标题。只有一个提交时可以省略，用那个提交自己的标题。 */
  subject?: string;
}

function indent(body: string): string {
  return body
    .split('\n')
    .map((line) => (line.length === 0 ? '' : `  ${line}`))
    .join('\n');
}

/**
 * 把几个提交合成一条合并提交的说明。每个提交的尾注块在它自己的末尾，所以逐个处理：
 * 智能体的署名按配置项去掉，其余的尾注（人类的共同作者、签署）去重之后放到合并提交的末尾，
 * 这样它们仍然是这一条合并提交的尾注，平台认得出共同作者。
 */
export function composeSquashMessage(input: SquashInput, policy: AgentTrailerPolicy, options: TrailerOptions): TrailerResult {
  assertPolicy(policy);
  if (input.commits.length === 0) throw new PrFlowError('no-commits', '没有可以合并的提交说明');
  const parts = input.commits.map(splitTrailers);
  const given = input.subject?.trim() ?? '';
  if (given.length === 0 && parts.length > 1) throw new PrFlowError('bad-subject', '不止一个提交时要给出合并提交的标题');
  const title = given.length > 0 ? given : (parts[0]?.subject ?? '');
  if (title.length === 0) throw new PrFlowError('bad-subject', '合并提交要有标题');

  // 只有一个提交时正文直接用它的；不止一个时逐条列出，正文缩进。
  const sections =
    parts.length === 1
      ? [parts[0]?.body ?? '']
      : parts.map((part) => (part.body.length === 0 ? `* ${part.subject}` : `* ${part.subject}\n\n${indent(part.body)}`));
  const removed: CommitTrailer[] = [];
  const kept: CommitTrailer[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    for (const trailer of part.trailers) {
      if (policy === 'strip' && isAgentTrailer(trailer, options)) {
        removed.push(trailer);
        continue;
      }
      const key = trailer.raw.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(trailer);
    }
  }
  const text = join(title, sections.filter((section) => section.trim().length > 0).join('\n\n'), kept.map((trailer) => trailer.raw).join('\n'));
  return { text, removed, kept };
}
