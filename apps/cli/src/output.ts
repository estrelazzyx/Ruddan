/**
 * 输出：给人看的一段文字，或者给脚本看的一份回执（DP-11、FR-OPS-08）。
 *
 * --json 时每条命令只输出一行 JSON，成功与失败同一个形状，回执里带「下一步」：
 *
 *   {"ok":true,"command":"pair create","data":{…},"next":["在另一台设备上运行：…"]}
 *   {"ok":false,"command":"thread list","error":{"code":"not_running","message":"…"},"next":["…"]}
 *
 * 不加 --json 时把同样的事情写成人话；出错写到标准错误。退出码：0 办成了，1 没办成，2 用法错了。
 */
import { asCliError, displayWidth } from './errors.ts';

/** 把文字补到指定的显示宽度。中文按两格算。 */
export function pad(text: string, width: number): string {
  const current = displayWidth(text);
  return current >= width ? text : `${text}${' '.repeat(width - current)}`;
}

export interface Sink {
  out(line: string): void;
  err(line: string): void;
}

export interface Context {
  sink: Sink;
  json: boolean;
  /** 例如 pair create。 */
  command: string;
}

export interface Receipt<T> {
  ok: true;
  command: string;
  data: T;
  next: string[];
}

export interface Failure {
  ok: false;
  command: string;
  error: { code: string; message: string };
  next: string[];
}

export function succeed<T>(context: Context, data: T, print: (data: T) => void, next: string[] = []): number {
  if (context.json) {
    const receipt: Receipt<T> = { ok: true, command: context.command, data, next };
    context.sink.out(JSON.stringify(receipt));
  } else {
    print(data);
    if (next.length > 0) {
      context.sink.out('');
      context.sink.out(next.length === 1 ? `下一步：${next[0] ?? ''}` : '下一步：');
      next.slice(next.length === 1 ? 1 : 0).forEach((line) => context.sink.out(`  ${line}`));
    }
  }
  return 0;
}

export function fail(context: Context, error: unknown): number {
  const cli = asCliError(error);
  if (context.json) {
    const failure: Failure = {
      ok: false,
      command: context.command,
      error: { code: cli.code, message: cli.message },
      next: cli.hint === null ? [] : [cli.hint],
    };
    context.sink.out(JSON.stringify(failure));
  } else {
    context.sink.err(`ruddan ${context.command}: ${cli.message}`);
    if (cli.hint !== null) context.sink.err(`下一步：${cli.hint}`);
  }
  return cli.usage ? 2 : 1;
}

/** 两列的小表：左边补齐到同一宽度。中文按两格算。 */
export function rows(pairs: ReadonlyArray<readonly [string, string]>): string[] {
  const width = Math.max(...pairs.map(([label]) => label.length + 2));
  return pairs.map(([label, value]) => `${label.padEnd(width)}${value}`);
}

export function formatTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const date = new Date(ms);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** 还有多久，或者已经过了多久。 */
export function untilText(ms: number | null | undefined, now = Date.now()): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const seconds = Math.round(Math.abs(ms - now) / 1_000);
  const text = seconds < 60 ? `${seconds} 秒` : seconds < 3_600 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${Math.floor(seconds / 3_600)} 小时 ${Math.floor((seconds % 3_600) / 60)} 分`;
  return ms > now ? `还有 ${text}` : `已过去 ${text}`;
}
