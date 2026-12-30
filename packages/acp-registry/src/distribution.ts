import type { RegistryAgent } from './model.ts';

/** 本机是哪一种“系统-架构”。 */
export interface HostPlatform {
  /** `process.platform` 的取值。 */
  platform: string;
  /** `process.arch` 的取值。 */
  arch: string;
  /** Linux 上只有确认是 musl 才填。 */
  libc?: 'gnu' | 'musl';
}

export type PlatformTarget =
  | 'darwin-aarch64'
  | 'darwin-x86_64'
  | 'linux-aarch64'
  | 'linux-x86_64'
  | 'linux-aarch64-musl'
  | 'linux-x86_64-musl'
  | 'windows-aarch64'
  | 'windows-x86_64';

export function platformTarget(host: HostPlatform): PlatformTarget | null {
  const os = host.platform === 'darwin' ? 'darwin' : host.platform === 'linux' ? 'linux' : host.platform === 'win32' ? 'windows' : null;
  const arch = host.arch === 'arm64' ? 'aarch64' : host.arch === 'x64' ? 'x86_64' : null;
  if (os === null || arch === null) return null;
  return `${os}-${arch}${os === 'linux' && host.libc === 'musl' ? '-musl' : ''}` as PlatformTarget;
}

/** 这个本机可以用的二进制目标，按优先次序。Windows on ARM 在没有原生版本时可以跑 x86_64 的。 */
export function targetCandidates(target: PlatformTarget): PlatformTarget[] {
  return target === 'windows-aarch64' ? [target, 'windows-x86_64'] : [target];
}

export type DistributionPlan =
  | {
      kind: 'binary';
      target: PlatformTarget;
      archive: string;
      sha256: string | null;
      cmd: string;
      args: string[];
      env: Record<string, string>;
    }
  | {
      kind: 'npx' | 'uvx';
      package: string;
      args: string[];
      env: Record<string, string>;
    };

/**
 * 这个智能体在本机怎么分发：先是本机的二进制，再是 npx 包，最后是 uvx 包。都没有就返回 null。
 * 二进制优先，因为只有它的内容是 Ruddan 能自己核对的。
 */
export function planDistribution(agent: RegistryAgent, target: PlatformTarget | null): DistributionPlan | null {
  if (target !== null) {
    const hit = targetCandidates(target).find((candidate) => agent.distribution.binary[candidate] !== undefined);
    const chosen = hit === undefined ? undefined : agent.distribution.binary[hit];
    if (hit !== undefined && chosen !== undefined) {
      return { kind: 'binary', target: hit, archive: chosen.archive, sha256: chosen.sha256, cmd: chosen.cmd, args: [...chosen.args], env: { ...chosen.env } };
    }
  }
  const kind = agent.distribution.npx !== null ? 'npx' : agent.distribution.uvx !== null ? 'uvx' : null;
  if (kind === null) return null;
  const pkg = kind === 'npx' ? agent.distribution.npx : agent.distribution.uvx;
  if (pkg === null) return null;
  return { kind, package: pkg.package, args: [...pkg.args], env: { ...pkg.env } };
}
