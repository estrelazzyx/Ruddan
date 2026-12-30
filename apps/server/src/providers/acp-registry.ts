import { isAbsolute } from 'node:path';
import {
  AcpRegistry,
  toProviderSpec,
  type LaunchPolicy,
  type LaunchSpec,
  type PackageRecipe,
  type RegistryDeps,
} from '@marina/acp-registry';
import { isExecutableFile } from '../discover.ts';
import { resolveBinary, type BinaryResolution, type ResolveOptions } from './overrides.ts';
import { findApprovalBypassArg, findSecretArg, isCredentialLikeName } from './policy.ts';
import { ProviderInstances } from './instances.ts';
import type { ProviderInstance } from './types.ts';

/**
 * ACP 注册表与“提供方实例”之间的接缝（FR-PRV-09、15）。
 *
 * 注册表里的智能体走与用户手填完全相同的那条路：同一份启动策略、同一个 `ProviderInstances` 的校验，
 * 最后得到一份启动计划交给 ACP 驱动。这里不新增任何规则，只把两边接起来。
 * 按包名引用 `@marina/acp-registry`（已在根目录 `npm install` 时链接）；`apps/server/package.json` 里要声明这一条依赖。
 */

/** 注册表条目要过的启动策略：就是 providers 的这一份，没有第二份规则。 */
export const LAUNCH_POLICY: LaunchPolicy = { isCredentialLikeName, findSecretArg, findApprovalBypassArg };

export type AcpRegistryDeps = Omit<RegistryDeps, 'launchPolicy'>;

/** 建一个用真实启动策略的注册表实例。其余依赖见 `@marina/acp-registry` 的 `RegistryDeps`。 */
export function createAcpRegistry(deps: AcpRegistryDeps): AcpRegistry {
  return new AcpRegistry({ ...deps, launchPolicy: LAUNCH_POLICY });
}

/**
 * 把一个注册表智能体（装好的，或包管理器的命令）登记成一个驱动为 acp 的提供方实例，程序记在实例的 `program` 上
 * （装好的是绝对路径，包管理器的是要在 PATH 上找的名字）。参数与环境变量照旧过 `validateInstance`；不合法会直接抛错，和用户手填时一样。
 */
export function registerAgentProvider(deps: { instances: ProviderInstances }, source: LaunchSpec | PackageRecipe): ProviderInstance {
  const { driverId, program, ...fields } = toProviderSpec(source);
  return deps.instances.create({ ...fields, driverId, program });
}

/**
 * 注册表智能体的程序在哪里。装好的是绝对路径：先确认它还是可执行文件，是就直接用，不去 PATH 上找。
 * 包管理器的名字（npx、uvx）照旧走 `resolveBinary`，所以用户在设置里对它的路径覆盖照样生效。
 */
export function resolveAgentProgram(program: string, options: ResolveOptions = {}): BinaryResolution {
  if (!isAbsolute(program)) return resolveBinary(program, options);
  if (isExecutableFile(program)) return { status: 'found', path: program, source: 'override' };
  return { status: 'overrideInvalid', override: program, fallback: null };
}
