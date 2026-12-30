import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_ENVIRONMENT_SETTINGS,
  PERMISSION_MODES,
  type EnvironmentSettings,
  type NotificationKind,
  type PermissionMode,
  type WorktreeCleanup,
} from '@marina/contracts';

const FILE = 'settings.json';
const NOTIFICATION_KINDS: readonly NotificationKind[] = ['approval', 'question', 'ready', 'failed', 'quota'];
const CLEANUP_MODES: readonly WorktreeCleanup[] = ['ask', 'autoOnMerge', 'keepDays'];
/** 回收时长最短一分钟，最长三十天。 */
const IDLE_RECLAIM_MIN = 60_000;
const IDLE_RECLAIM_MAX = 30 * 24 * 60 * 60_000;
/** 改动要二次确认的设置：默认模式（FR-PRM-02）与网络访问（FR-ENV-05）。 */
const SENSITIVE_KEYS: readonly string[] = ['defaultMode', 'networkAccess'];
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

export type SettingsUpdateResult =
  | { ok: true; settings: EnvironmentSettings; changed: string[] }
  | {
      ok: false;
      code: 'invalid_params' | 'confirmation_required' | 'conflict';
      message: string;
      /** 只在需要确认时带上：确认凭据与给用户看的一句话说明。 */
      confirmToken?: string;
      summary?: string;
    };

type Params = Record<string, unknown>;

const isRecord = (value: unknown): value is Params => typeof value === 'object' && value !== null && !Array.isArray(value);
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

function invalid(message: string): SettingsUpdateResult {
  return { ok: false, code: 'invalid_params', message };
}

/**
 * 校验并归一一份补丁；不合法时返回一句说明。只认契约里声明的键。
 * 嵌套的设置以**当前值**为底合并：只改一个通知选项，不会把别的选项重置成默认值。
 */
function normalizePatch(raw: unknown, base: EnvironmentSettings): Partial<EnvironmentSettings> | string {
  if (!isRecord(raw)) return 'patch 必须是一个对象';
  if (Object.keys(raw).length === 0) return 'patch 是空的';
  const patch: Params = {};
  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case 'defaultMode':
        if (!PERMISSION_MODES.includes(value as PermissionMode)) return 'defaultMode 不是受支持的运行模式';
        patch[key] = value;
        break;
      case 'keepAwake':
      case 'networkAccess':
      case 'newThreadsUseWorktree':
        if (!isBoolean(value)) return `${key} 必须是布尔值`;
        patch[key] = value;
        break;
      case 'worktreeCleanup':
        if (!CLEANUP_MODES.includes(value as WorktreeCleanup)) return 'worktreeCleanup 不合法';
        patch[key] = value;
        break;
      case 'keepDays':
        if (value !== null && !(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 365)) {
          return 'keepDays 必须是 null 或 1 到 365 之间的整数';
        }
        patch[key] = value;
        break;
      case 'idleReclaimMs':
        if (
          value !== null &&
          !(typeof value === 'number' && Number.isInteger(value) && value >= IDLE_RECLAIM_MIN && value <= IDLE_RECLAIM_MAX)
        ) {
          return 'idleReclaimMs 必须是 null（不回收）或不小于一分钟的毫秒数';
        }
        patch[key] = value;
        break;
      case 'notifications': {
        if (!isRecord(value)) return 'notifications 必须是一个对象';
        const current = base.notifications;
        const next: Params = {};
        if (value.enabled !== undefined) {
          if (!isBoolean(value.enabled)) return 'notifications.enabled 必须是布尔值';
          next.enabled = value.enabled;
        }
        if (value.privacyMode !== undefined) {
          if (!isBoolean(value.privacyMode)) return 'notifications.privacyMode 必须是布尔值';
          next.privacyMode = value.privacyMode;
        }
        if (value.kinds !== undefined) {
          if (!isRecord(value.kinds)) return 'notifications.kinds 必须是一个对象';
          const kinds: Params = {};
          for (const [kind, enabled] of Object.entries(value.kinds)) {
            if (!(NOTIFICATION_KINDS as readonly string[]).includes(kind)) return `未知的通知类型：${kind}`;
            if (!isBoolean(enabled)) return `notifications.kinds.${kind} 必须是布尔值`;
            kinds[kind] = enabled;
          }
          next.kinds = kinds;
        }
        if (value.quietHours !== undefined) {
          if (!isRecord(value.quietHours)) return 'notifications.quietHours 必须是一个对象';
          const hours: Params = {};
          if (value.quietHours.enabled !== undefined) {
            if (!isBoolean(value.quietHours.enabled)) return 'quietHours.enabled 必须是布尔值';
            hours.enabled = value.quietHours.enabled;
          }
          for (const field of ['start', 'end'] as const) {
            const clock = value.quietHours[field];
            if (clock === undefined) continue;
            if (typeof clock !== 'string' || !CLOCK.test(clock)) return `quietHours.${field} 必须是 HH:MM`;
            hours[field] = clock;
          }
          next.quietHours = hours;
        }
        for (const unknown of Object.keys(value)) {
          if (!['enabled', 'privacyMode', 'kinds', 'quietHours'].includes(unknown)) return `未知的设置键：notifications.${unknown}`;
        }
        patch.notifications = {
          ...current,
          ...next,
          kinds: { ...current.kinds, ...(isRecord(next.kinds) ? next.kinds : {}) },
          quietHours: { ...current.quietHours, ...(isRecord(next.quietHours) ? next.quietHours : {}) },
        };
        break;
      }
      case 'telemetry':
        return '请在本机的使用数据设置中逐项选择';
      default:
        return `未知的设置键：${key}`;
    }
  }
  return patch as Partial<EnvironmentSettings>;
}

/** 把存盘的那一份与默认值合并，补上后来才加的键。 */
function withDefaults(stored: unknown): EnvironmentSettings {
  if (!isRecord(stored)) return structuredClone(DEFAULT_ENVIRONMENT_SETTINGS) as EnvironmentSettings;
  const base = structuredClone(DEFAULT_ENVIRONMENT_SETTINGS) as unknown as Params;
  for (const key of Object.keys(base)) {
    // 旧版本承诺只存偏好。升级、还原或手动修改设置文件都不能替代本机授权。
    if (key === 'telemetry') continue;
    const value = stored[key];
    if (value === undefined) continue;
    // 旧设置损坏时保持关闭，不能把字符串 "false" 当成开启指令。
    if (key === 'keepAwake' && !isBoolean(value)) continue;
    const current = base[key];
    if (isRecord(current) && isRecord(value)) {
      const merged = { ...current, ...value };
      if (isRecord(current.kinds) && isRecord(value.kinds)) merged.kinds = { ...current.kinds, ...value.kinds };
      if (isRecord(current.quietHours) && isRecord(value.quietHours)) merged.quietHours = { ...current.quietHours, ...value.quietHours };
      base[key] = merged;
    } else {
      base[key] = value;
    }
  }
  if (!CLEANUP_MODES.includes(base.worktreeCleanup as WorktreeCleanup)) base.worktreeCleanup = 'ask';
  if (base.keepDays !== null && !(typeof base.keepDays === 'number' && Number.isInteger(base.keepDays) &&
    base.keepDays >= 1 && base.keepDays <= 365)) {
    base.keepDays = null;
    if (base.worktreeCleanup === 'keepDays') base.worktreeCleanup = 'ask';
  }
  return base as unknown as EnvironmentSettings;
}

/**
 * 环境级设置（FR-OPS-01）：存在这台机器的数据目录里，所有设备连上来看到的是同一份。
 * 设备级的设置（语言、主题等）不在这里，由各设备自己保存。
 */
export class SettingsStore {
  private readonly file: string;
  private readonly now: () => number;
  private readonly confirmTtlMs: number;
  private readonly telemetrySelection: (() => EnvironmentSettings['telemetry']) | undefined;
  private value: EnvironmentSettings;
  /** 等着确认的改动：凭据 → 补丁指纹与过期时间。 */
  private readonly confirmations = new Map<string, { fingerprint: string; expiresAt: number }>();
  private readonly listeners = new Set<(settings: EnvironmentSettings, changed: string[]) => void>();

  constructor(dataDir: string, deps: { now?: () => number; confirmTtlMs?: number; telemetrySelection?: () => EnvironmentSettings['telemetry'] } = {}) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, FILE);
    this.now = deps.now ?? Date.now;
    this.confirmTtlMs = deps.confirmTtlMs ?? 5 * 60_000;
    this.telemetrySelection = deps.telemetrySelection;
    this.value = this.load();
  }

  get(): EnvironmentSettings {
    const settings = structuredClone(this.value);
    if (this.telemetrySelection) settings.telemetry = this.telemetrySelection();
    return settings;
  }

  subscribe(listener: (settings: EnvironmentSettings, changed: string[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 修改设置。补丁逐键校验，有一个不合法就整份不生效。
   * 改默认模式或网络访问要先走一次确认：第一次返回 confirmation_required，带上凭据重发才生效。
   */
  update(rawPatch: unknown, confirmToken?: string, expectedRule?: unknown): SettingsUpdateResult {
    const patch = normalizePatch(rawPatch, this.value);
    if (typeof patch === 'string') return invalid(patch);

    // FR-OPS-02。与落盘在同一段同步操作内比较，避免最后一次界面读取后又有设备更改了该项。
    if (expectedRule !== undefined) {
      const keys = Object.keys(patch);
      const key = keys[0];
      if (confirmToken !== undefined || keys.length !== 1 || (key !== 'newThreadsUseWorktree' && key !== 'idleReclaimMs') ||
          !isRecord(expectedRule) || Object.keys(expectedRule).length !== 1 || !Object.hasOwn(expectedRule, key)) {
        return invalid('条件更新只能核对并修改同一项线程规则');
      }
      const expected = normalizePatch(expectedRule, this.value);
      if (typeof expected === 'string') return invalid(expected);
      if (expected[key] !== this.value[key]) return { ok: false, code: 'conflict', message: '线程规则已更改，请重新核对' };
    }

    const changed: string[] = [];
    for (const key of Object.keys(patch) as (keyof EnvironmentSettings)[]) {
      if (JSON.stringify(patch[key]) !== JSON.stringify(this.value[key])) changed.push(key);
    }
    const sensitive = changed.filter((key) => SENSITIVE_KEYS.includes(key));
    if (sensitive.length > 0) {
      const fingerprint = JSON.stringify(sensitive.map((key) => [key, patch[key as keyof Partial<EnvironmentSettings>]]));
      const pending = confirmToken === undefined ? undefined : this.confirmations.get(confirmToken);
      if (pending === undefined || pending.fingerprint !== fingerprint || pending.expiresAt <= this.now()) {
        if (confirmToken !== undefined) this.confirmations.delete(confirmToken);
        const token = randomUUID();
        this.confirmations.set(token, { fingerprint, expiresAt: this.now() + this.confirmTtlMs });
        return { ok: false, code: 'confirmation_required', message: describe(sensitive), confirmToken: token, summary: describe(sensitive) };
      }
      this.confirmations.delete(confirmToken as string);
    }
    if (changed.length === 0) return { ok: true, settings: this.get(), changed: [] };

    const next = { ...this.value, ...patch } as EnvironmentSettings;
    this.save(next);
    this.value = next;
    for (const listener of this.listeners) listener(this.get(), changed);
    return { ok: true, settings: this.get(), changed };
  }

  private load(): EnvironmentSettings {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      // 不存在就按默认值启动。读不出来（权限、磁盘故障）直接报错，不去猜。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return withDefaults(null);
      throw error;
    }
    try {
      return withDefaults(JSON.parse(text) as unknown);
    } catch {
      // 内容残缺：按默认值启动。存盘的那一份先不动，下次写入时才替换。
      return withDefaults(null);
    }
  }

  private save(settings: EnvironmentSettings): void {
    // 先写临时文件再改名，避免写到一半崩溃留下残缺的设置。
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/** 给用户看的一句话：这次要改的是什么、改成什么。 */
function describe(keys: string[]): string {
  return keys
    .map((key) => {
      switch (key) {
        case 'defaultMode':
          return '新线程的默认运行模式';
        case 'networkAccess':
          return '是否允许从其他设备访问这台机器上的智能体';
        default:
          return key;
      }
    })
    .join('、')
    .concat('。请确认这是你本人要改的。');
}
