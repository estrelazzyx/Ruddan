import type { ProviderPath, Transport, TransportParams } from '../../lib/transport.ts';

export const MAX_PROGRAM_PATH = 4096;
type Client = Pick<Transport, 'kind' | 'session' | 'connectionState' | 'supports'>;

export function canManagePaths(client: Client, guest: boolean) {
  return !guest && client.kind === 'live' && client.connectionState === 'online' && client.session === null &&
    client.supports('provider.paths') && client.supports('provider.setPath');
}

// 路径只作为一个文件名交给主机。不展开 ~、环境变量或引号，也不尝试执行命令。
export function validProgramPath(value: string) {
  if (!value || value.length > MAX_PROGRAM_PATH || value !== value.trim() || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) return false;
  if (/[/\\](?:\.{1,2})?$/.test(value)) return false;
  return /^\/[^/\\]/.test(value) || /^[a-z]:[/\\][^/\\]/i.test(value);
}

export function pathChange(entry: ProviderPath, value: string | null): TransportParams<'provider.setPath'> | null {
  if (value === entry.path || (value !== null && !validProgramPath(value))) return null;
  return { binary: entry.binary, path: value, expectedPath: entry.path };
}

export function pathFailure(code: string) {
  switch (code) {
    case 'conflict': return 'conflict';
    case 'offline':
    case 'outcome_unknown': return 'uncertain';
    case 'invalid_params':
    case 'not_found': return 'notExecutable';
    default: return 'failed';
  }
}
