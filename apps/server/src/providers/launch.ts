import { isAbsolute } from 'node:path';
import { buildChildEnv } from './policy.ts';
import { selectArgs, type ArgRule, type ProbeResult } from './probe.ts';
import type { ProviderInstance } from './types.ts';

/** 密钥从哪里来。实现方决定密钥存在哪（例如系统钥匙串）；这个模块自己不落盘、不打日志。 */
export interface SecretSource {
  /** 取不到时返回 null。 */
  get(name: string): string | null;
}

/** 驱动收得了什么。由接线方按驱动的真实能力填写，不按输出形态猜（DP-3）。 */
export interface DriverShape {
  output: 'terminal' | 'structured';
  /**
   * 能否在启动时从标准输入读一段配置。终端型驱动不能：往它的标准输入写东西等于往终端里打字。
   * 没有驱动声明支持之前一律是 false，密钥改由环境变量交给官方程序。
   */
  acceptsStdinConfig: boolean;
}

export interface LaunchPlanInput {
  instance: ProviderInstance;
  driver: DriverShape;
  /** 已经找好的绝对路径，来自逐个覆盖或 PATH 搜索（见 overrides.ts）。 */
  binary: string;
  cwd: string;
  serverEnv: Readonly<Record<string, string | undefined>>;
  secrets: SecretSource;
  /** 这个实例的探测结果；还没探测过时为 null，这时不加任何有版本要求的参数。 */
  probe: ProbeResult | null;
  /** 驱动给的规则：哪个参数从哪个版本起可用。 */
  argRules?: readonly ArgRule[];
}

/** 启动一个实例所需的全部东西。密钥只出现在 stdinConfig 或 env 里，绝不出现在 command 里。 */
export interface LaunchPlan {
  instanceId: string;
  command: string[];
  cwd: string;
  env: Record<string, string>;
  /** 驱动声明支持时才有值；否则为 null，密钥在 env 里。 */
  stdinConfig: Record<string, string> | null;
  /** 这次启动依据的探测结果。 */
  probe: ProbeResult | null;
}

/**
 * 组出一份启动计划（FR-PRV-03、14、16）。
 * 取不到密钥、或者密钥的值出现在参数或普通环境变量里，都直接拒绝启动：不降级，也不悄悄换一种传法。
 */
export function buildLaunchPlan(input: LaunchPlanInput): LaunchPlan {
  const { instance } = input;
  if (!isAbsolute(input.binary)) throw new Error('启动提供方时程序路径必须是绝对路径');

  const secrets: Record<string, string> = {};
  for (const name of instance.secretNames) {
    const value = input.secrets.get(name);
    if (value === null || value === '') throw new Error(`取不到密钥“${name}”，不能启动“${instance.label}”`);
    secrets[name] = value;
  }

  const env = buildChildEnv(input.serverEnv, instance.env);
  const command = [input.binary, ...instance.args, ...selectArgs(input.probe, input.argRules ?? [])];

  // 兜底：用户可能把密钥的值直接贴进了参数或环境变量。那样的话它会在 ps 里或数据库里露出来。
  for (const [name, value] of Object.entries(secrets)) {
    if (command.some((part) => part.includes(value))) {
      throw new Error(`密钥“${name}”的值出现在启动参数里。密钥不能放在命令行参数里`);
    }
    if (Object.values(env).some((configured) => configured.includes(value))) {
      throw new Error(`密钥“${name}”的值被直接配成了环境变量。请删掉那条配置，只保留密钥登记`);
    }
  }

  let stdinConfig: Record<string, string> | null = null;
  if (input.driver.acceptsStdinConfig) {
    stdinConfig = secrets;
  } else {
    // 终端型驱动只能从环境变量读。这是官方程序自己的用法；值只在内存里，不进参数、不落库。
    Object.assign(env, secrets);
  }

  return {
    instanceId: instance.id,
    command,
    cwd: input.cwd,
    env,
    stdinConfig,
    probe: input.probe,
  };
}
