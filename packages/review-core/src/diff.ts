/**
 * 统一 diff 文本（`git diff` 的输出）的解析。
 *
 * 纯函数，不碰文件系统。界面上的 diff 视图、行内批注的定位、“实际改了什么”都建立在它上面（FR-REV）。
 * 处理这些情况：新增、删除、重命名、复制、二进制、权限变更、CRLF、文件末尾没有换行、带引号转义的路径。
 *
 * 字段名与 `@marina/contracts` 的 `DiffLine`、`DiffHunk`、`FileDiff` 保持一致（这里多出的字段是补充信息）。
 */
import type { FileDiff } from '@marina/contracts';

export type LineType = 'context' | 'add' | 'del';

export interface DiffLine {
  type: LineType;
  /** 在旧文件里的行号；新增行没有。 */
  oldNo: number | null;
  /** 在新文件里的行号；删除行没有。 */
  newNo: number | null;
  /** 不带行首标记、不带行尾换行符的内容。 */
  text: string;
  /** 这个位置之后文件就结束了，且没有换行符。 */
  noNewline: boolean;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** `@@` 之后的章节标题，git 有时会给。 */
  heading: string | null;
  lines: DiffLine[];
}

export type FileChangeKind = 'added' | 'deleted' | 'modified' | 'renamed' | 'copied';

export interface ParsedFile {
  path: string;
  /** 重命名或复制时的旧路径。 */
  oldPath: string | null;
  kind: FileChangeKind;
  isBinary: boolean;
  oldMode: string | null;
  newMode: string | null;
  hunks: Hunk[];
  additions: number;
  deletions: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?(.*))?$/;
/** `--- a/path`、`+++ b/path`。路径可能被 C 风格的引号包着。 */
const PATH_HEADER = /^(---|\+\+\+) (.*?)(?:\t.*)?$/;
const GIT_HEADER = /^(?:"((?:[^"\\]|\\.)*)"|(\S+)) (?:"((?:[^"\\]|\\.)*)"|(\S+))$/;

function emptyFile(): ParsedFile {
  return { path: '', oldPath: null, kind: 'modified', isBinary: false, oldMode: null, newMode: null, hunks: [], additions: 0, deletions: 0 };
}

/** 去掉 `a/`、`b/` 前缀，解开 C 风格的引号与转义（git 对含特殊字符的路径会这么做）。 */
export function cleanPath(raw: string): string | null {
  let path = raw.trim();
  if (path === '/dev/null') return null;
  if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) path = unquote(path.slice(1, -1));
  // 文件本身就叫 a/x 或 b/x 的情况极少，这里按 git 的约定去掉前缀。
  return path.replace(/^[ab]\//, '');
}

/** `diff --git` 那一行 `a/x b/x` 的部分。路径可能带引号。两侧不一样（重命名）时取新路径。 */
function parseGitHeader(rest: string): string | null {
  const match = GIT_HEADER.exec(rest.trim());
  if (!match) return null;
  const left = cleanPath(match[1] === undefined ? (match[2] ?? '') : `"${match[1]}"`);
  const right = cleanPath(match[3] === undefined ? (match[4] ?? '') : `"${match[3]}"`);
  return left && right && left === right ? left : (right ?? left);
}

function unquote(inner: string): string {
  const bytes: number[] = [];
  const raw = Buffer.from(inner, 'utf8');
  const simple: Record<number, number> = { 0x5c: 0x5c, 0x22: 0x22, 0x74: 0x09, 0x6e: 0x0a, 0x72: 0x0d, 0x61: 0x07, 0x62: 0x08, 0x66: 0x0c, 0x76: 0x0b };
  for (let index = 0; index < raw.length; index += 1) {
    const byte = raw[index] as number;
    if (byte !== 0x5c /* \ */) {
      bytes.push(byte);
      continue;
    }
    const next = raw[index + 1];
    if (next !== undefined && simple[next] !== undefined) {
      bytes.push(simple[next] as number);
      index += 1;
    } else if (next !== undefined && next >= 0x30 && next <= 0x37) {
      let octal = 0;
      let digits = 0;
      while (digits < 3 && raw[index + 1] !== undefined && (raw[index + 1] as number) >= 0x30 && (raw[index + 1] as number) <= 0x37) {
        octal = octal * 8 + (raw[index + 1] as number) - 0x30;
        index += 1;
        digits += 1;
      }
      bytes.push(octal & 0xff);
    } else if (next !== undefined) {
      bytes.push(next);
      index += 1;
    } else {
      bytes.push(byte);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function makeLine(type: LineType, oldNo: number | null, newNo: number | null, text: string): DiffLine {
  return { type, oldNo, newNo, text: text.replace(/\r$/, ''), noNewline: false };
}

/** 解析一份统一 diff。认不出来的行会被跳过，不会让整个解析失败。 */
export function parseUnifiedDiff(text: string): ParsedFile[] {
  const lines = String(text).split('\n');
  const files: ParsedFile[] = [];
  let file: ParsedFile | null = null;
  let hunk: Hunk | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  let oldNo = 0;
  let newNo = 0;

  const closeHunk = (): void => {
    hunk = null;
    oldLeft = 0;
    newLeft = 0;
  };
  const closeFile = (): void => {
    closeHunk();
    if (!file) return;
    // 只有重命名和复制才有“旧路径”；其余情况两侧同名，不算。
    if (file.kind !== 'renamed' && file.kind !== 'copied') file.oldPath = null;
    for (const item of file.hunks) {
      file.additions += item.lines.filter((line) => line.type === 'add').length;
      file.deletions += item.lines.filter((line) => line.type === 'del').length;
    }
    files.push(file);
    file = null;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? '';

    if (raw.startsWith('diff --git ')) {
      closeFile();
      file = emptyFile();
      // 先从这一行取一个路径：删除的文件没有 `+++ b/…` 那一行，只能靠这里。
      file.path = parseGitHeader(raw.slice('diff --git '.length)) ?? '';
      continue;
    }
    if (!file) continue;

    if (hunk) {
      // “\ No newline at end of file” 属于上一行。
      if (raw.startsWith('\\')) {
        const last = hunk.lines.at(-1);
        if (last) last.noNewline = true;
        continue;
      }
      const marker = raw[0] ?? '';
      const body = raw.slice(1);
      let candidate: DiffLine | null = null;
      // 空字符串只可能是末尾因换行而产生的那个分段，或者是内容为空的上下文行。
      if (raw === '' && oldLeft > 0 && newLeft > 0) candidate = makeLine('context', oldNo++, newNo++, '');
      else if (marker === ' ' && oldLeft > 0 && newLeft > 0) candidate = makeLine('context', oldNo++, newNo++, body);
      else if (marker === '+' && newLeft > 0) candidate = makeLine('add', null, newNo++, body);
      else if (marker === '-' && oldLeft > 0) candidate = makeLine('del', oldNo++, null, body);
      if (candidate) {
        hunk.lines.push(candidate);
        if (candidate.type !== 'add') oldLeft -= 1;
        if (candidate.type !== 'del') newLeft -= 1;
        continue;
      }
      // 这个块读完了（或遇到了不认识的行）：关掉它，这一行重新按头部处理。
      closeHunk();
      index -= 1;
      continue;
    }

    const header = HUNK_HEADER.exec(raw);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[3]);
      oldLeft = header[2] === undefined ? 1 : Number(header[2]);
      newLeft = header[4] === undefined ? 1 : Number(header[4]);
      hunk = { oldStart: oldNo, oldLines: oldLeft, newStart: newNo, newLines: newLeft, heading: header[5] || null, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (raw.startsWith('Binary files ') || raw.startsWith('GIT binary patch')) {
      file.isBinary = true;
      continue;
    }
    const pathHeader = PATH_HEADER.exec(raw);
    if (pathHeader) {
      const path = cleanPath(pathHeader[2] ?? '');
      if (pathHeader[1] === '---') file.oldPath = path;
      else if (path) file.path = path;
      continue;
    }
    if (raw.startsWith('new file mode ')) {
      file.kind = 'added';
      file.newMode = raw.slice('new file mode '.length).trim();
    } else if (raw.startsWith('deleted file mode ')) {
      file.kind = 'deleted';
      file.oldMode = raw.slice('deleted file mode '.length).trim();
    } else if (raw.startsWith('old mode ')) {
      file.oldMode = raw.slice('old mode '.length).trim();
    } else if (raw.startsWith('new mode ')) {
      file.newMode = raw.slice('new mode '.length).trim();
    } else if (raw.startsWith('rename from ')) {
      file.kind = 'renamed';
      file.oldPath = cleanPath(raw.slice('rename from '.length));
    } else if (raw.startsWith('rename to ')) {
      file.kind = 'renamed';
      file.path = cleanPath(raw.slice('rename to '.length)) ?? file.path;
    } else if (raw.startsWith('copy from ')) {
      file.kind = 'copied';
      file.oldPath = cleanPath(raw.slice('copy from '.length));
    } else if (raw.startsWith('copy to ')) {
      file.kind = 'copied';
      file.path = cleanPath(raw.slice('copy to '.length)) ?? file.path;
    }
  }
  closeFile();
  return files;
}

/** 转成契约里的线上形状。复制按新增计。 */
export function toFileDiff(file: ParsedFile): FileDiff {
  return {
    path: file.path,
    oldPath: file.oldPath,
    status: file.kind === 'copied' ? 'added' : file.kind,
    additions: file.additions,
    deletions: file.deletions,
    isBinary: file.isBinary,
    hunks: file.hunks,
  };
}

export interface SideLine {
  line: number;
  text: string;
  /** 没改动的上下文行，还是这一侧新增或删除的行。 */
  type: LineType;
}

function sideLines(file: ParsedFile, side: 'old' | 'new'): SideLine[] {
  const seen = new Set<number>();
  const result: SideLine[] = [];
  for (const hunk of file.hunks) {
    for (const item of hunk.lines) {
      const line = side === 'old' ? item.oldNo : item.newNo;
      if (line === null || seen.has(line)) continue;
      seen.add(line);
      result.push({ line, text: item.text, type: item.type });
    }
  }
  return result;
}

/** 新文件一侧的行（上下文行与新增行），带行号。批注按它定位。 */
export function newSideLines(file: ParsedFile): SideLine[] {
  return sideLines(file, 'new');
}

/** 旧文件一侧的行（上下文行与删除行），带行号。 */
export function oldSideLines(file: ParsedFile): SideLine[] {
  return sideLines(file, 'old');
}
