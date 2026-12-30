/**
 * RPC 参数的读取与校验。线上来的 params 一律先当 unknown，按字段逐个确认类型与长度；
 * 有一个不对就整条拒绝，不去猜用户想说什么。
 */
import { RpcError } from '@marina/contracts';

export type Params = Record<string, unknown>;

export const isRecord = (value: unknown): value is Params => typeof value === 'object' && value !== null && !Array.isArray(value);
export function invalid(message: string): never {
  throw new RpcError('invalid_params', message);
}

export function recordOf(params: unknown): Params {
  if (!isRecord(params)) invalid('params 必须是一个对象');
  return params as Params;
}

export function textOf(params: Params, key: string, max = 128): string {
  const value = params[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0')) invalid(`${key} 不合法`);
  return value;
}

/** 可选的字符串参数；给了就必须合法。 */
export function optionalText(params: Params, key: string, max = 128): string | undefined {
  if (params[key] === undefined) return undefined;
  return textOf(params, key, max);
}

export function optionalInt(params: Params, key: string, min: number, max: number): number | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    invalid(`${key} 必须是 ${min} 到 ${max} 之间的整数`);
  }
  return value;
}
