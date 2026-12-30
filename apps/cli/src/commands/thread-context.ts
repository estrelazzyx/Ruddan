/** 同一环境里核对线程和执行命令。结果未知时只给核对入口。 */
import type { RpcMethodName, RpcParams, RpcResult } from '@marina/contracts';
import { text } from '../args.ts';
import type { Caller } from '../client.ts';
import { withCaller, type CommandContext } from '../context.ts';
import { CliError, select, usageError } from '../errors.ts';

export const call = async <M extends RpcMethodName>(
  caller: Caller, method: M, params: RpcParams<M>, kind: 'read' | 'write',
): Promise<RpcResult<M>> => await caller.call(method, params, kind) as RpcResult<M>;

export function required(context: CommandContext, name: string): string {
  const value = text(context.args, name);
  if (!value?.trim()) throw usageError('请提供 --' + name, context.command);
  return value;
}

export function withThread(context: CommandContext, recheck: string | { command: string; commandId: string }, body: (caller: Caller, id: string) => Promise<number>) {
  return withCaller(context, async caller => {
    const { threads } = await call(caller, 'thread.list', { includeArchived: true }, 'read');
    let id: string;
    try {
      id = select(threads, context.args.positionals[0] ?? '', '线程').id;
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      throw new CliError(error.code, error.message, { usage: error.usage, hint: '运行 ruddan thread list --all 核对线程标识' });
    }
    try {
      return await body(caller, id);
    } catch (error) {
      if (!(error instanceof CliError) || !['conflict', 'outcome_unknown'].includes(error.code)) throw error;
      const command = typeof recheck === 'string' ? recheck : recheck.command;
      const key = typeof recheck === 'string' ? '' : '操作标识 ' + recheck.commandId + '。';
      const prefix = error.code === 'outcome_unknown' ? key + '未自动重发。' : '';
      throw new CliError(error.code, error.message, { hint: prefix + '先在同一环境核对 ruddan ' + command + ' ' + id });
    }
  });
}
