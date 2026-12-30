/**
 * 命令行里的错误。code 是给脚本看的（--json 时原样给出），hint 是给人看的「接下来怎么办」。
 * message 里永远不含配对码、令牌、票据与私钥。
 */
export class CliError extends Error {
  readonly code: string;
  readonly hint: string | null;
  /** 2 表示用法错了（参数不对），1 表示事情没办成。 */
  readonly usage: boolean;

  constructor(code: string, message: string, options: { hint?: string; usage?: boolean } = {}) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.hint = options.hint ?? null;
    this.usage = options.usage === true;
  }
}

/** 用法错了：指出是哪里，并说该看哪段帮助。 */
export function usageError(message: string, command: string): CliError {
  return new CliError('usage', message, { usage: true, hint: `看用法：ruddan ${command} --help` });
}

/** 把任何错误变成 CliError。已经是的不动。 */
export function asCliError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof Error) {
    const tagged = error as unknown as { code?: unknown; permanent?: unknown };
    const code = typeof tagged.code === 'string' ? tagged.code : 'unknown';
    return new CliError(code, error.message, {
      hint: tagged.permanent === true ? '重试没有用：先按上面说的处理' : undefined,
    });
  }
  return new CliError('unknown', String(error));
}

/**
 * 选择器：人不想敲完整的标识。可以用标识的前缀，也可以用名字（完全相同，或者唯一的前缀）。
 * 对不上、或者对上不止一个，都报错并把手下的候选列出来，不猜。
 */
export function select<T extends { id: string }>(
  items: readonly T[],
  selector: string,
  what: string,
  nameOf: (item: T) => string | null = () => null,
): T {
  const wanted = selector.trim();
  if (wanted === '') throw usageError(`${what}不能是空的`, '');
  const exact = items.filter((item) => item.id === wanted);
  if (exact.length === 1 && exact[0] !== undefined) return exact[0];
  const named = items.filter((item) => nameOf(item) === wanted);
  if (named.length === 1 && named[0] !== undefined) return named[0];
  const prefixed = items.filter((item) => item.id.startsWith(wanted) || (nameOf(item) ?? '').startsWith(wanted));
  if (prefixed.length === 1 && prefixed[0] !== undefined) return prefixed[0];
  const candidates = items.map((item) => (nameOf(item) === null ? item.id : `${item.id}（${nameOf(item) ?? ''}）`));
  if (candidates.length === 0) throw new CliError('not_found', `没有${what}可选`, { hint: '先运行 ruddan env list 看看有哪些' });
  if (prefixed.length > 1) {
    throw usageError(`${what}「${selector}」对上了 ${prefixed.length} 个：${prefixed.map((item) => item.id).join('、')}。请多写几位`, 'env');
  }
  throw new CliError('not_found', `没有${what}「${selector}」。手下的有：${candidates.slice(0, 12).join('、')}`, {
    hint: '运行 ruddan env list 看完整的列表',
  });
}

/** 一个显示宽度：中文、全角标点算两格。表格对齐用。 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    // 东亚文字、全角标点、CJK 部件的宽字符范围；组合标记不占宽度。
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe4f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6);
    if (code >= 0x0300 && code <= 0x036f) continue;
    width += wide ? 2 : 1;
  }
  return width;
}
