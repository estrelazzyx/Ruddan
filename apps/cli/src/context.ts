/**
 * 每条命令拿到的东西，以及一条命令的形状。
 */
import { flag, text } from './args.ts';
import type { CommandSpec, FlagSpec, ParsedArgs } from './args.ts';
import { openCaller, type Caller } from './client.ts';
import { usageError } from './errors.ts';
import type { Context } from './output.ts';
import type { ClientState } from './state.ts';
import type { Target } from './target.ts';

export interface CommandContext extends Context {
  args: ParsedArgs;
  state: ClientState;
  /** 这次调用连到哪个环境。 */
  target: Target;
}

/** 一条能执行的命令（树的叶子）。 */
export interface Leaf {
  /** 命令词，例如 pair create。 */
  path: readonly string[];
  spec: CommandSpec;
  run(context: CommandContext): Promise<number>;
}

/** 每条命令都认的参数。 */
export const GLOBAL_FLAGS: Record<string, FlagSpec> = {
  json: { kind: 'boolean', help: '只输出一行 JSON 回执：{ ok, command, data | error, next }。给脚本用' },
  url: { kind: 'string', value: '地址', help: '连这个地址而不是本机：ws://…/rpc、host:端口，或 user@host（SSH）。本机回环的 http:// 地址算本机' },
  env: { kind: 'string', value: '环境', help: '用环境簿里的一个环境（标识的前缀，或名字）' },
  timeout: { kind: 'string', value: '秒', help: '远程连接等连上的上限。默认 15 秒' },
};

/** 打开调用入口、做完、关掉。连接打不开时在这里就抛出去。 */
export async function withCaller<T>(context: CommandContext, body: (caller: Caller) => Promise<T>): Promise<T> {
  const seconds = Number(text(context.args, 'timeout') ?? 15);
  if (!Number.isFinite(seconds) || seconds <= 0) throw usageError('--timeout 要是正数（秒）', context.command);
  const caller = await openCaller(context.target, context.state, { timeoutMs: seconds * 1_000 });
  try {
    return await body(caller);
  } finally {
    await caller.close();
  }
}

export const wantsJson = (context: CommandContext): boolean => flag(context.args, 'json');
