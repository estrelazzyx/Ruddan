/**
 * ruddan rpc：原样调用契约里的一个方法。人与脚本、智能体共用同一组方法（DP-11、FR-OPS-08）。
 *
 *   ruddan rpc thread.list
 *   ruddan rpc thread.create '{"title":"试试","cwd":"/tmp","driverId":"…"}' --write
 *   ruddan rpc thread.send '{"threadId":"…","text":"你好"}' --idempotency-key my-message-1
 *
 * 写操作请加 --write：断了线它不会被悄悄重发，而是明确告诉你结果未知（FR-RMT-16）。
 * --idempotency-key 会作为 commandId 放进参数：带同一个键重试，服务端不会做两遍。
 */
import { flag, text } from '../args.ts';
import type { Leaf } from '../context.ts';
import { withCaller } from '../context.ts';
import { usageError } from '../errors.ts';
import { succeed } from '../output.ts';

export const rpc: Leaf = {
  path: ['rpc'],
  spec: {
    summary: '原样调用一个方法（契约里的方法名）。参数是一段 JSON。',
    usage: 'rpc <方法> [参数 JSON] [--idempotency-key 键] [--write]',
    flags: {
      'idempotency-key': { kind: 'string', value: '键', help: '幂等键：作为 commandId 放进参数。带同一个键重试，服务端不会做两遍' },
      write: { kind: 'boolean', help: '这是一次写操作：断线时不重发，明确报「结果未知」' },
    },
    positionals: [{ name: '方法', required: true }, { name: '参数 JSON' }],
    detail: [
      '方法名与参数的形状以 @marina/contracts 为准（packages/contracts/src/methods.ts）。',
      '作用域由服务端逐个方法校验：连远程环境时，只有这台设备被授予的作用域内的方法才调得动（FR-RMT-06）。',
    ],
  },
  async run(context) {
    const method = context.args.positionals[0] ?? '';
    if (!/^[a-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9.]*$/.test(method)) {
      throw usageError(`方法名应该形如 thread.list，不是「${method}」`, 'rpc');
    }
    let params: unknown = {};
    const raw = context.args.positionals[1];
    if (raw !== undefined) {
      try {
        params = JSON.parse(raw);
      } catch (error) {
        throw usageError(`参数不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`, 'rpc');
      }
    }
    const key = text(context.args, 'idempotency-key');
    if (key !== undefined) {
      if (typeof params !== 'object' || params === null || Array.isArray(params)) throw usageError('用了 --idempotency-key 时，参数必须是一个 JSON 对象', 'rpc');
      params = { ...(params as Record<string, unknown>), commandId: key };
    }
    const kind = flag(context.args, 'write') || key !== undefined ? 'write' : 'read';
    const result = await withCaller(context, (caller) => caller.call(method, params, kind));
    if (context.json) return succeed(context, result, () => {});
    // 不加 --json 时也输出 JSON：原样的结果本来就不是给人逐字读的，脚本与人都拿同一份。
    context.sink.out(JSON.stringify(result, null, 2));
    return 0;
  },
};
