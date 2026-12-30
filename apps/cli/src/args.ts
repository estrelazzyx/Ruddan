/**
 * 手写的参数解析：只认长参数（--name value、--flag），不做缩写，不猜。
 * 每条命令先声明自己认哪些参数，解析与帮助都用这一份声明，所以帮助不会和实际行为对不上。
 */
import { CliError } from './errors.ts';

export type FlagSpec = {
  /** string 要带一个值；boolean 是开关；repeatable 可以写多次。 */
  kind: 'string' | 'boolean' | 'repeatable';
  help: string;
  /** 值长什么样，帮助里显示，例如「<地址>」。 */
  value?: string;
};

export interface CommandSpec {
  /** 一行摘要。 */
  summary: string;
  /** 用法行，不带前面的 ruddan。 */
  usage: string;
  flags: Record<string, FlagSpec>;
  /** 位置参数：名字与是否必需。 */
  positionals?: { name: string; required?: boolean; many?: boolean; help?: string }[];
  /** 详细说明（帮助里在用法之后）。 */
  detail?: string[];
}

export interface ParsedArgs {
  positionals: string[];
  values: Map<string, string | true | string[]>;
}

export function parseArgs(argv: readonly string[], spec: CommandSpec, command: string): ParsedArgs {
  const values = new Map<string, string | true | string[]>();
  const positionals: string[] = [];
  const bad = (message: string): CliError => new CliError('usage', message, { usage: true, hint: `看用法：ruddan ${command} --help` });
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) break;
    // -- 之后的东西都当位置参数，哪怕是 -- 开头的（例如 --help 本身要当参数传给 rpc）。
    if (token === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith('--')) {
      const equals = token.indexOf('=');
      const name = equals < 0 ? token.slice(2) : token.slice(2, equals);
      const flag = spec.flags[name];
      if (flag === undefined) throw bad(`不认识的参数：${token}`);
      if (flag.kind === 'boolean') {
        if (equals >= 0) throw bad(`${token} 是开关，不带值`);
        values.set(name, true);
        continue;
      }
      const value = equals >= 0 ? token.slice(equals + 1) : argv[index + 1];
      if (value === undefined || value === '') throw bad(`${token} 后面需要一个值`);
      if (equals < 0) index += 1;
      if (flag.kind === 'repeatable') {
        const existing = values.get(name);
        values.set(name, Array.isArray(existing) ? [...existing, value] : [value]);
      } else {
        values.set(name, value);
      }
      continue;
    }
    if (token === '-') {
      positionals.push(token);
      continue;
    }
    positionals.push(token);
  }
  const declared = spec.positionals ?? [];
  const required = declared.filter((item) => item.required === true).length;
  if (positionals.length < required) {
    throw bad(`少了参数：${declared.slice(positionals.length).map((item) => `<${item.name}>`).join(' ')}`);
  }
  const maxPositionals = declared.length === 0 ? 0 : declared.some((item) => item.many === true) ? Number.POSITIVE_INFINITY : declared.length;
  if (positionals.length > maxPositionals) {
    throw bad(`多了一个参数：${positionals[maxPositionals] ?? ''}`);
  }
  return { positionals, values };
}

export function text(args: ParsedArgs, name: string): string | undefined {
  const value = args.values.get(name);
  return typeof value === 'string' ? value : undefined;
}

export function list(args: ParsedArgs, name: string): string[] {
  const value = args.values.get(name);
  return Array.isArray(value) ? value : [];
}

export function flag(args: ParsedArgs, name: string): boolean {
  return args.values.get(name) === true;
}

/** 生成帮助文本。 */
export function helpOf(command: string, spec: CommandSpec, extraFlags: Record<string, FlagSpec> = {}): string {
  const lines = [spec.summary, '', `用法：ruddan ${spec.usage || command}`, ''];
  const flags = { ...spec.flags, ...extraFlags };
  const rows = Object.entries(flags).map(([name, flagSpec]) => {
    const left = `--${name}${flagSpec.kind === 'boolean' ? '' : ` <${flagSpec.value ?? name}>`}${flagSpec.kind === 'repeatable' ? '（可多次）' : ''}`;
    return `${left}    ${flagSpec.help}` as const;
  });
  if ((spec.positionals?.length ?? 0) > 0) {
    lines.push('位置参数：', ...(spec.positionals ?? []).map((item) => `  <${item.name}>${item.help === undefined ? '' : `    ${item.help}`}`));
  }
  if (rows.length > 0) {
    lines.push('参数：', ...rows.map((row) => `  ${row}`));
  }
  for (const line of spec.detail ?? []) {
    if (line === '') lines.push('');
    else lines.push(line);
  }
  return `${lines.join('\n')}\n`;
}
