/**
 * 提供方实例：同一驱动下的不同身份（个人、工作）各占一个实例。
 * 实例是设置与状态的边界，两个实例不共享任何可变状态（FR-PRV-03）。
 *
 * 实例只用来区分归属，不做多账号轮换（平台红线 3）：这里没有任何“挑一个还有额度的实例”的接口。
 */

export interface ProviderInstance {
  id: string;
  /** 驱动标识，对应适配器的 id。 */
  driverId: string;
  /** 给人看的名字。 */
  label: string;
  /**
   * 这个实例运行哪个程序：PATH 上的名字（例如包管理器），或绝对路径（例如注册表装好的智能体）。
   * 注册表来的智能体一定有；用户手填的可以留空，由调用方按驱动决定。
   */
  program: string | null;
  /** 用来区分身份的数据目录；为 null 表示沿用官方程序自己的默认位置（FR-PRV-10）。 */
  dataDir: string | null;
  /** 显式配置的环境变量。子进程只继承基础变量和这里列出的变量。 */
  env: Record<string, string>;
  /** 额外的启动参数。不得含密钥，也不得含跳过审批的参数。 */
  args: string[];
  /** 用到的密钥的名字。值不落库，启动时才从密钥源取出（FR-PRV-16）。 */
  secretNames: string[];
  /** 这个实例同时进行的回合上限（FR-PRV-17）。 */
  maxConcurrentTurns: number;
  createdAt: number;
  updatedAt: number;
}

/** `program` 可以不写，不写就是 null。 */
export type NewProviderInstance = Omit<ProviderInstance, 'id' | 'createdAt' | 'updatedAt' | 'program'> & { program?: string | null };

export type ProviderInstancePatch = Partial<NewProviderInstance>;
