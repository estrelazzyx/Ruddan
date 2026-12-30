/**
 * 这个包对外的数据形状：依赖、目录里的一个智能体、装好之后的样子、启动规格。
 * 放在这里是为了让 `registry.ts` 只剩流程。
 */

import type { DatabaseSync } from 'node:sqlite';
import type { ExtractLimits, ExtractedFile } from './archive.ts';
import type { DistributionPlan, HostPlatform, PlatformTarget } from './distribution.ts';
import type { DownloadLimits, FetchLike, LookupLike } from './download.ts';
import type { RegistryErrorReason } from './errors.ts';
import type { LaunchPolicy, RejectedEntry, RegistryAgent } from './model.ts';
import type { ThirdPartyNotice } from './notice.ts';

/** 这个包对数据库的全部要求。服务端的 `Db` 满足它，不需要改 `db.ts`。 */
export interface SchemaDb {
  ensureSchema(module: string, migrations: readonly string[]): void;
  raw: DatabaseSync;
}

/** 管理员的开关。每次用到时现问，所以改了立即生效。 */
export interface RegistryPolicy {
  registryAgentsEnabled(): boolean;
}

export type IndexSource = 'registry' | 'file' | 'manual';

export interface RegistryDeps {
  db: SchemaDb;
  /** 数据目录（绝对路径）。智能体装在它下面的 `acp-agents/` 里。 */
  dataDir: string;
  launchPolicy: LaunchPolicy;
  policy: RegistryPolicy;
  /** 不给就用全局 fetch 与系统域名解析。测试里换成假的，不联网。 */
  fetch?: FetchLike;
  lookup?: LookupLike;
  now?: () => number;
  /** 不给就按当前进程判断。 */
  platform?: HostPlatform;
  limits?: { download?: Partial<DownloadLimits>; extract?: Partial<ExtractLimits> };
  registryUrl?: string;
  /** 一份确认凭据有效期多久，默认 15 分钟。 */
  confirmTtlMs?: number;
}

export interface CacheInfo {
  source: IndexSource;
  url: string;
  version: string;
  fetchedAt: number;
  rejected: RejectedEntry[];
}

export interface AgentListing {
  agent: RegistryAgent;
  /** 这个智能体在本机的分发方式；null 表示本机用不了。 */
  plan: DistributionPlan | null;
  installed: boolean;
  /** 装好的那个有没有被停用；没装时是 false。 */
  enabled: boolean;
  /** 二进制分发有没有公布校验和；不是二进制分发时是 null。 */
  checksumPublished: boolean | null;
  installable: boolean;
  /** 不能装的原因；能装时是 null。 */
  reason: RegistryErrorReason | null;
}

export interface InstallPreview {
  agent: RegistryAgent;
  target: PlatformTarget;
  archive: string;
  sha256: string;
  cmd: string;
  args: string[];
  env: Record<string, string>;
  notice: ThirdPartyNotice;
  /** 交给 install 的确认凭据。 */
  confirmToken: string;
}

export interface InstalledAgent {
  agentId: string;
  name: string;
  version: string;
  target: string;
  sha256: string;
  archiveUrl: string;
  /** 第一个是安装目录里那个程序的绝对路径。 */
  command: string[];
  env: Record<string, string>;
  enabled: boolean;
  installedAt: number;
  installDir: string;
  /** 安装时每个文件的 SHA-256，verifyInstalled 用它对账。 */
  manifest: ExtractedFile[];
}

export type InstallOutcome = { status: 'installed' | 'already-installed'; agent: InstalledAgent };

/** 装好的智能体怎么启动。交给 ACP 驱动时 `command` 原样作为 `StartSessionInput.command`。 */
export interface LaunchSpec {
  source: 'registry';
  thirdParty: true;
  agentId: string;
  name: string;
  version: string;
  command: string[];
  env: Record<string, string>;
  sha256: string;
}

/** 包管理器分发的命令。Ruddan 不运行它，只给用户看、让用户自己决定。 */
export interface PackageRecipe {
  source: 'registry';
  thirdParty: true;
  agentId: string;
  name: string;
  version: string;
  manager: 'npx' | 'uvx';
  package: string;
  command: string[];
  env: Record<string, string>;
  notice: ThirdPartyNotice;
}

export interface VerificationResult {
  ok: boolean;
  /** 内容和安装时不一样了。 */
  changed: string[];
  /** 不见了。 */
  missing: string[];
  /** 安装之后多出来的。 */
  added: string[];
}

/** “驱动为 acp 的提供方规格”。字段与 `NewProviderInstance` 对齐，交给 `ProviderInstances` 走与用户手填完全相同的校验。 */
export interface ProviderSpec {
  driverId: 'acp';
  label: string;
  /** 程序：绝对路径（装好的），或 PATH 上的名字（包管理器）。 */
  program: string;
  args: string[];
  env: Record<string, string>;
  dataDir: null;
  secretNames: [];
  maxConcurrentTurns: number;
}

/** 把一个注册表智能体变成“驱动为 acp 的提供方规格”，交给 `ProviderInstances.create`。 */
export function toProviderSpec(source: LaunchSpec | PackageRecipe): ProviderSpec {
  const [program, ...args] = source.command;
  if (program === undefined) throw new Error('命令是空的');
  return {
    driverId: 'acp',
    label: source.name,
    program,
    args,
    env: { ...source.env },
    dataDir: null,
    secretNames: [],
    maxConcurrentTurns: 1,
  };
}
