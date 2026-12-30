/** 可用于新线程的配置摘要。路径、参数、环境变量不离开本机。 */
export interface ProviderChoice {
  id: string;
  driverId: string;
  label: string;
}

export interface ProviderInstanceConfig {
  driverId: string;
  label: string;
  /** 可执行文件绝对路径或 PATH 上的程序名。 */
  program: string;
  /** 实例独占的主目录。留空时由主机分配。 */
  dataDir: string | null;
  args: string[];
  env: Record<string, string>;
  maxConcurrentTurns: number;
}

export interface ProviderInstanceSettings extends ProviderInstanceConfig {
  id: string;
  dataDir: string;
  updatedAt: number;
  /** 已有关联对话或正被启用的机器人使用。 */
  referenced: boolean;
  usedByBot?: true;
  usedByTrigger?: true;
}

export interface ProviderInstanceCheck {
  version: string | null;
  checkedAt: number;
  supports: Record<string, boolean>;
}

export interface ProviderInstanceList {
  instances: ProviderInstanceSettings[];
}

export type ProviderSaveParams =
  | { config: ProviderInstanceConfig; id?: never; expectedUpdatedAt?: never }
  | { config: ProviderInstanceConfig; id: string; expectedUpdatedAt: number };

export type ProviderWait =
  | { kind: 'capacity'; position: number; limit: number }
  | { kind: 'rateLimited'; position: number; resetAt: number };

/** 复用线程状态事件，旧客户端可以继续展示通用运行状态。 */
export function providerWait(reason: string | null | undefined): ProviderWait | null {
  const match = /^provider:(capacity|rateLimited):([1-9]\d*):([1-9]\d*)$/.exec(reason ?? '');
  if (!match) return null;
  const position = Number(match[2]), value = Number(match[3]);
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(value)) return null;
  if (match[1] === 'capacity') return { kind: 'capacity', position, limit: value };
  return value <= 8.64e15 ? { kind: 'rateLimited', position, resetAt: value } : null;
}

/** 仍处于提交之前的可撤回阶段，可能还在准备工作区。 */
export function awaitingProvider(thread: { status: string; statusReason: string | null; provider: { instanceId: string | null } } | null | undefined): boolean {
  return !!thread?.provider.instanceId && thread.status === 'running' && (thread.statusReason === 'provider:preparing' ||
    thread.statusReason === 'installing' || !!providerWait(thread.statusReason));
}
