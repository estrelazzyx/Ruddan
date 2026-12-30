/**
 * 提供方实例与设置（FR-PRV-03、10、14、16；FR-INS-08）。
 *
 * 接线方式（由服务端内核负责人接进编排器，这个模块自己不碰编排器）：
 * 1. 启动时：`new ProviderInstances({ db })`、`new BinaryOverrides({ db })`、`new ProbeCache({ db, runner: createCliProbeRunner() })`。
 *    表由各自的 ensureSchema 自管。
 * 2. 新建线程：`resolveBinary()` 找程序 → `probeCache.get()` 取版本与参数支持 → `buildLaunchPlan()` 得到命令、环境变量与 stdinConfig。
 *    线程上记下实例 id；`ThreadSpec` 里的 command 与 env 取自启动计划。`env` 可能含密钥，所以照旧不放进对外的 ThreadSummary。
 * 3. 自检（`provider.discover`）：`runDiscovery` 里查找程序的那一步换成 `resolveBinary(binary, { overrides, servicePath, shellPath })`，
 *    设置里就能逐个覆盖程序路径；覆盖的路径不对时如实报出来（overrideInvalid），不悄悄换回 PATH 里的那个。
 * 4. 并发（FR-PRV-17）：回合开始前 `turnGate.acquire(instance, threadId)`；没拿到就先把这条线程的回复压住，
 *    把 `wait` 里的原因给界面看（并发满：上限、进行中几个、排第几；额度受限：预计恢复时间）。
 *    回合结束 `release(instanceId)` 再 `settle(instance)`，它返回现在可以启动的线程，按先来后到。
 *    收到驱动的 `rateLimited` 事件就 `noteRateLimited(instanceId, resetAt)`；这个实例上有回合正常结束就 `clearRateLimited`。
 * 5. ACP 注册表（FR-PRV-09、15）：`createAcpRegistry({ db, dataDir, policy, … })` 用这里同一份启动策略建注册表实例；
 *    用户装好（或选定）一个注册表智能体后 `registerAgentProvider()` 把它登记成驱动为 acp 的实例（程序记在实例的 `program` 上），
 *    启动时用 `resolveAgentProgram()` 找程序，再走上面第 2 步。细节见 `acp-registry.ts` 与 `packages/acp-registry/README.md`。
 * 6. 终端宿主要判断“前台进程是不是智能体的程序”时，名单用 `registeredAgentPrograms(instances)`：取自登记过的实例，不写死厂商名（DP-3）。
 *
 * 等别人定的两件事（已写进协同板第 12 节）：
 * - “未登录”这一项目前没有被动的探测办法：判断它要么读官方程序的凭据文件，要么真的发一次请求，两条都越线。
 * - 密钥的交付通道：驱动声明能从标准输入读配置时走 stdinConfig；否则只能经环境变量交给官方程序。命令行参数是绝对不走的。
 */

export { ProviderInstances, registeredAgentPrograms, validateInstance } from './instances.ts';
export { TurnGate } from './turn-gate.ts';
export type { TurnGateDeps, TurnGateStatus, TurnGrant, TurnWait } from './turn-gate.ts';
export { buildLaunchPlan } from './launch.ts';
export type { DriverShape, LaunchPlan, LaunchPlanInput, SecretSource } from './launch.ts';
export { BASE_ENV_NAMES, buildChildEnv, findApprovalBypassArg, findSecretArg, isCredentialLikeName } from './policy.ts';
export {
  createCliProbeRunner,
  mentionsArg,
  parseVersion,
  compareVersions,
  selectArgs,
  ProbeCache,
} from './probe.ts';
export type { ArgRule, ProbeResult, ProbeRunner } from './probe.ts';
export { BinaryOverrides, resolveBinary } from './overrides.ts';
export type { BinaryOverride, BinaryResolution, ResolveOptions } from './overrides.ts';
export { LAUNCH_POLICY, createAcpRegistry, registerAgentProvider, resolveAgentProgram } from './acp-registry.ts';
export type { AcpRegistryDeps } from './acp-registry.ts';
export type { NewProviderInstance, ProviderInstance, ProviderInstancePatch } from './types.ts';
