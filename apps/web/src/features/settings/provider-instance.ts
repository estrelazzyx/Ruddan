import type { ProviderInstanceConfig, ProviderInstanceSettings, Transport } from '../../lib/transport.ts';

export const agents = [
  { id: 'codex', name: 'Codex', program: 'codex' },
  { id: 'claude', name: 'Claude Code', program: 'claude' },
  { id: 'opencode', name: 'OpenCode 2', program: 'opencode' },
  { id: 'acp', name: 'ACP', program: '' },
] as const;

export function canManageInstances(client: Pick<Transport, 'kind' | 'session' | 'connectionState' | 'supports'>, guest: boolean) {
  return !guest && client.kind === 'live' && client.session === null && client.connectionState === 'online' &&
    client.supports('provider.instanceSettings') && client.supports('provider.saveInstance') &&
    client.supports('provider.removeInstance') && client.supports('provider.probeInstance');
}

export function instanceDraft(row?: ProviderInstanceSettings) {
  return {
    label: row?.label ?? '', driverId: row?.driverId ?? 'codex', program: row?.program ?? 'codex',
    home: row?.dataDir ?? '', args: row?.args.join('\n') ?? '',
    env: Object.entries(row?.env ?? {}).map(([name, value]) => name + '=' + value).join('\n'),
    limit: String(row?.maxConcurrentTurns ?? 1),
  };
}

type Draft = ReturnType<typeof instanceDraft>;
type Parsed = { ok: true; config: ProviderInstanceConfig } |
  { ok: false; issue: 'badLabel' | 'badProgram' | 'badLimit' | 'badEnv' | 'badArgs' | 'private' };

const credential = /(?:^|[_-])(?:key(?:_id)?|token|secret|password|passwd|pass|pwd|passphrase|credentials?|auth|oauth|cookie)$/i;
const looksPrivate = /(?:^|\s)(?:Bearer|Basic)\s+\S+|:\/\/[^/\s@]+:[^/\s@]+@|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;

/** 按行解析，不调用 shell，不分割值内的等号和空格。主机仍负责最终校验。 */
export function parseDraft(input: Draft): Parsed {
  const label = input.label.trim(), program = input.program.trim();
  if (!label || label.length > 72) return { ok: false, issue: 'badLabel' };
  if (!program || program.length > 1024 || !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.+-]*|\/.+|[a-zA-Z]:[/\\].+)$/.test(program)) {
    return { ok: false, issue: 'badProgram' };
  }
  const maxConcurrentTurns = Number(input.limit);
  if (!/^[1-9][0-9]?$/.test(input.limit) || maxConcurrentTurns > 64) return { ok: false, issue: 'badLimit' };
  const args = input.args.split(/\r?\n/).filter(line => line.trim() !== '');
  if (args.length > 31 || args.some(a => a.length > 4096)) return { ok: false, issue: 'badArgs' };
  if (args.some(arg => looksPrivate.test(arg) || (arg.startsWith('-') && credential.test(arg.split('=')[0]!)))) {
    return { ok: false, issue: 'private' };
  }
  const env: Record<string, string> = {};
  for (const line of input.env.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const index = line.indexOf('=');
    const name = line.slice(0, index), value = line.slice(index + 1);
    if (index < 1 || !/^[A-Za-z_][A-Za-z_0-9]{0,127}$/.test(name) || name === '__proto__' ||
        Object.hasOwn(env, name) || value.length > 4096 || Object.keys(env).length >= 64) {
      return { ok: false, issue: 'badEnv' };
    }
    if (credential.test(name) || looksPrivate.test(value)) return { ok: false, issue: 'private' };
    env[name] = value;
  }
  return { ok: true, config: {
    label, program, driverId: input.driverId, dataDir: input.home.trim() || null, args, env, maxConcurrentTurns,
  } };
}
