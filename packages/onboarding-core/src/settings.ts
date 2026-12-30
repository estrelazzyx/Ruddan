/**
 * 设置的作用域（FR-OPS-01、02）。
 *
 * 设置分两类：设备级（外观、快捷键、通知偏好）只存本机；环境级（提供方、线程规则、工作树清理、定时任务）存在对应的环境。
 * - 不可用的设置目标不得回落到另一个环境：往离线或不存在的环境写，报 target-unavailable，哪里都不写。
 * - 「全部环境」是一次显式的批量修改：调用方列出环境，逐个执行并报告每个环境的结果。它不是全局默认值，也不承诺同步，
 *   所以这里没有任何「设置全局默认值」的接口。
 * 每个设置键静态声明自己的作用域，写错作用域直接拒绝。存储全部通过注入的接口。
 */
export type SettingScope = 'device' | 'environment';

export interface SettingSpec {
  key: string;
  scope: SettingScope;
}

export type SettingsBag = Readonly<Record<string, unknown>>;

export type SettingsErrorCode = 'unknown-key' | 'scope-mismatch' | 'target-unavailable';

export class SettingsError extends Error {
  readonly code: SettingsErrorCode;

  constructor(code: SettingsErrorCode, message: string) {
    super(message);
    this.name = 'SettingsError';
    this.code = code;
  }
}

/** 设置键的清单。一个键只能声明一次。 */
export class SettingsRegistry {
  private readonly scopes = new Map<string, SettingScope>();

  constructor(specs: readonly SettingSpec[]) {
    for (const spec of specs) {
      if (this.scopes.has(spec.key)) throw new Error(`设置键重复声明：${spec.key}`);
      this.scopes.set(spec.key, spec.scope);
    }
  }

  scopeOf(key: string): SettingScope | undefined {
    return this.scopes.get(key);
  }

  /** 键必须存在，并且属于 scope。 */
  assertScope(key: string, scope: SettingScope): void {
    const declared = this.scopes.get(key);
    if (declared === undefined) throw new SettingsError('unknown-key', `没有声明过的设置键：${key}`);
    if (declared !== scope) {
      throw new SettingsError('scope-mismatch', `设置「${key}」是${declared === 'device' ? '设备级' : '环境级'}的，不能当${scope === 'device' ? '设备级' : '环境级'}设置来写`);
    }
  }
}

/** 默认的设置键清单。取值范围以需求文档 6.16 的 FR-OPS-01 为准。 */
export const DEFAULT_SETTING_SPECS: readonly SettingSpec[] = [
  { key: 'appearance.theme', scope: 'device' },
  { key: 'appearance.fontSize', scope: 'device' },
  { key: 'shortcuts.palette', scope: 'device' },
  { key: 'notifications.desktop', scope: 'device' },
  { key: 'notifications.sound', scope: 'device' },
  { key: 'notifications.quietHours', scope: 'device' },
  { key: 'providers.instances', scope: 'environment' },
  { key: 'providers.defaults', scope: 'environment' },
  { key: 'threads.rules', scope: 'environment' },
  { key: 'worktree.cleanup', scope: 'environment' },
  { key: 'worktree.layout', scope: 'environment' },
  { key: 'schedules.tasks', scope: 'environment' },
];

type Maybe<T> = T | Promise<T>;

/** 设备级设置的存储。只在本机。 */
export interface DeviceSettingsStore {
  read(): Maybe<SettingsBag>;
  write(bag: SettingsBag): Maybe<void>;
}

/** 各个环境的设置访问。怎么连到环境由调用方决定。 */
export interface EnvironmentGateway {
  isAvailable(environmentId: string): Maybe<boolean>;
  read(environmentId: string): Maybe<SettingsBag>;
  write(environmentId: string, bag: SettingsBag): Maybe<void>;
}

export interface BatchResult {
  appliedTo: string[];
  failed: { environmentId: string; reason: string }[];
}

export class Settings {
  private readonly registry: SettingsRegistry;
  private readonly device: DeviceSettingsStore;
  private readonly environments: EnvironmentGateway;

  constructor(options: { registry: SettingsRegistry; device: DeviceSettingsStore; environments: EnvironmentGateway }) {
    this.registry = options.registry;
    this.device = options.device;
    this.environments = options.environments;
  }

  async getDevice(key: string): Promise<unknown> {
    this.registry.assertScope(key, 'device');
    return (await this.device.read())[key];
  }

  async setDevice(key: string, value: unknown): Promise<void> {
    this.registry.assertScope(key, 'device');
    await this.device.write({ ...(await this.device.read()), [key]: value });
  }

  async getEnvironment(environmentId: string, key: string): Promise<unknown> {
    this.registry.assertScope(key, 'environment');
    await this.assertAvailable(environmentId);
    return (await this.environments.read(environmentId))[key];
  }

  async setEnvironment(environmentId: string, patch: SettingsBag): Promise<void> {
    for (const key of Object.keys(patch)) this.registry.assertScope(key, 'environment');
    await this.assertAvailable(environmentId);
    await this.environments.write(environmentId, { ...(await this.environments.read(environmentId)), ...patch });
  }

  /**
   * 对调用方列出的每一个环境执行同一次修改，返回每个环境的结果。
   * 这是一次性的批量修改：之后某个环境改了，不会同步给别的环境。
   */
  async applyToAll(environmentIds: readonly string[], patch: SettingsBag): Promise<BatchResult> {
    // 先把键全部校验一遍：写错作用域是程序错误，不应该改到一半才发现。
    for (const key of Object.keys(patch)) this.registry.assertScope(key, 'environment');
    const result: BatchResult = { appliedTo: [], failed: [] };
    for (const environmentId of new Set(environmentIds)) {
      try {
        await this.setEnvironment(environmentId, patch);
        result.appliedTo.push(environmentId);
      } catch (error) {
        result.failed.push({
          environmentId,
          reason: error instanceof SettingsError ? error.code : 'error',
        });
      }
    }
    return result;
  }

  private async assertAvailable(environmentId: string): Promise<void> {
    if (!(await this.environments.isAvailable(environmentId))) {
      throw new SettingsError('target-unavailable', `环境不可用，设置没有写到任何地方：${environmentId}`);
    }
  }
}

export function createMemoryDeviceStore(initial: SettingsBag = {}): DeviceSettingsStore & { bag: SettingsBag } {
  let bag: SettingsBag = { ...initial };
  return {
    get bag() {
      return bag;
    },
    read: () => bag,
    write: (next) => {
      bag = { ...next };
    },
  };
}

export interface MemoryEnvironments extends EnvironmentGateway {
  /** 每个环境当前的环境级设置。 */
  readonly store: Map<string, SettingsBag>;
  /** 标成离线之后，对这些环境的读写都会报 target-unavailable。 */
  readonly offline: Set<string>;
  /** 写入记录，用来核对「没有写到别的环境」。 */
  readonly writes: string[];
}

export function createMemoryEnvironments(ids: readonly string[], initial: SettingsBag = {}): MemoryEnvironments {
  const store = new Map<string, SettingsBag>(ids.map((id) => [id, { ...initial }]));
  const offline = new Set<string>();
  const writes: string[] = [];
  const assertKnown = (environmentId: string): void => {
    if (!store.has(environmentId)) throw new Error(`未知的环境：${environmentId}`);
  };
  return {
    store,
    offline,
    writes,
    isAvailable: (environmentId) => store.has(environmentId) && !offline.has(environmentId),
    read: (environmentId) => {
      assertKnown(environmentId);
      return { ...(store.get(environmentId) ?? {}) };
    },
    write: (environmentId, bag) => {
      assertKnown(environmentId);
      store.set(environmentId, { ...bag });
      writes.push(environmentId);
    },
  };
}
