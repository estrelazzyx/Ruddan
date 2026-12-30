/**
 * 这次调用连到哪个环境。规则是明写的，不猜：
 *
 *   --url <地址>            连这个地址（本机回环的 http 地址算本机；其余是远程路由，要先配对过）
 *   --env <环境>            环境簿里的某一个（标识前缀或名字），走它的路由与凭据
 *   MARINA_URL / MARINA_PORT 装好的 Ruddan 交给命令行时用：本机的服务端
 *   安装版没有可用的本机服务  保留离线命令，不自动尝试其他端口
 *   源码版未指定地址         本机回环 47100
 *
 * 一台只当客户端用的设备上本机没有服务端。那时默认的那条路会连不上，错误里会说怎么用 --env。
 */
import type { ParsedArgs } from './args.ts';
import type { ClientState } from './state.ts';
import { CliError, select } from './errors.ts';

export const DEFAULT_LOCAL = 'http://127.0.0.1:47100';

export type Target =
  | { kind: 'local'; baseUrl: string; unavailable?: never }
  | { kind: 'local'; baseUrl?: never; unavailable: 'stopped' | 'unverified' | 'no_port' }
  | { kind: 'address'; address: string }
  | { kind: 'environment'; entry: NonNullable<ReturnType<ClientState['book']['get']>> };

const loopbackHttp = /^http:\/\/(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|localhost)(:\d{1,5})?\/?$/i;

export function localBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const url = env['MARINA_URL']?.replace(/\/+$/, '') || `http://127.0.0.1:${env['MARINA_PORT'] || '47100'}`;
  if (!loopbackHttp.test(url) || !URL.canParse(url)) {
    throw new CliError('invalid_route', 'MARINA_URL 和 MARINA_PORT 仅用于本机回环服务', {
      hint: '请用 --env 或 --url 指定已配对的远程环境',
    });
  }
  return url;
}

export function resolveTarget(args: ParsedArgs, state: ClientState, env: Record<string, string | undefined> = process.env): Target {
  const url = args.values.get('url');
  const named = args.values.get('env');
  if (typeof url === 'string' && typeof named === 'string') {
    throw new CliError('usage', '--url 与 --env 只能给一个', { usage: true, hint: '--url 连一个地址；--env 用环境簿里的一个环境' });
  }
  if (typeof url === 'string') {
    const trimmed = url.trim();
    if (trimmed === '') throw new CliError('usage', '--url 后面的地址不能是空的', { usage: true });
    return loopbackHttp.test(trimmed) && URL.canParse(trimmed) ? { kind: 'local', baseUrl: trimmed } : { kind: 'address', address: trimmed };
  }
  if (typeof named === 'string') {
    return { kind: 'environment', entry: select(state.book.list(), named, '环境', (entry) => entry.name) };
  }
  const unavailable = env['MARINA_LAUNCHER_UNAVAILABLE'];
  if (unavailable === 'stopped' || unavailable === 'unverified' || unavailable === 'no_port') {
    return { kind: 'local', unavailable };
  }
  return { kind: 'local', baseUrl: localBaseUrl(env) };
}

/** 给人看的一句话：这次连的是谁。 */
export function describeTarget(target: Target): string {
  switch (target.kind) {
    case 'local':
      return target.unavailable ? '本机服务不可用' : `本机（${target.baseUrl}）`;
    case 'address':
      return target.address;
    default:
      return `环境「${target.entry.name}」`;
  }
}
