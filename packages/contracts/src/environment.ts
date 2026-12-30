/**
 * 环境、设置、自检、诊断与用量（FR-ENV、FR-OPS、FR-INS-08、FR-USE）。
 */
import type { PermissionMode } from './thread.ts';

/** 本机实际的防休眠状态。acOnly 表示由系统自动随电源变化启停。 */
export type KeepAwakeState = 'off' | 'checking' | 'acOnly' | 'active' | 'battery' | 'unknownPower' | 'unavailable' | 'unsupported';

/**
 * 本环境的运行状态，给已经连上的客户端与本机工具看。
 * 含数据目录与进程号，**不要发给未鉴权的远程连接**；对外用 EnvDescriptor。
 */
export interface EnvStatus {
  environmentId: string;
  name: string;
  version: string;
  /** 线协议版本。客户端不得假设服务端与自己同版本。 */
  protocol: number;
  pid: number;
  startedAt: number;
  /** 服务端当前时间，毫秒。远程连接先拿它校准时钟偏差，再发任何凭据（FR-SEC-07、§8.4）。 */
  now: number;
  dataDir: string;
  host: string;
  port: number;
  /** 是否开着网络访问（FR-ENV-05）。 */
  networkAccess: boolean;
  /** 旧版服务没有此字段。不能据设置开关本身推断主机正在保持唤醒。 */
  keepAwakeState?: KeepAwakeState;
  workingDirectory?: string;
  /**
   * 远程网关此刻的地址，只在开着网络访问时有值，否则为 null。
   * urls 是这台机器上别的设备可能连得上的地址（局域网与组网网卡，不含回环），给“共享与访问”页展示用。
   * 通道是明文的：建议在可信的网络里用，或者经 Tailscale、SSH 这类自带加密的通道连过来。
   */
  remote?: { port: number; urls: string[] } | null;
}

/**
 * 环境描述：任何人都能读，不带任何凭据，也不暴露本机路径。
 * 远程连接先确认对方是预期的环境，再发送任何凭据（FR-SEC-07）。
 */
export interface EnvDescriptor {
  environmentId: string;
  name: string;
  version: string;
  protocol: number;
  now: number;
}

/**
 * 智能体自检结果（FR-INS-08）。只做被动的存在性与版本检查：
 * 不启动会话，不触发登录流程，所以“是否已登录”在这里如实报告为 unknown。
 */
export interface ProviderPath {
  binary: string;
  /** null 表示自动查找，按服务进程和登录 shell 的顺序使用 PATH。 */
  path: string | null;
  /** 只检查用户手动指定的文件是否可执行。 */
  valid: boolean | null;
}

export type ProviderFinding =
  | { binary: string; status: 'found'; path: string; version: string | null; loginState: 'unknown'; customPath?: true }
  | { binary: string; status: 'overrideInvalid'; path: string }
  /** 在用户登录 shell 的 PATH 里找得到，但不在服务进程的 PATH 里。 */
  | { binary: string; status: 'notOnServicePath'; path: string; version?: string | null }
  | { binary: string; status: 'notInstalled' };

export interface DiscoveryReport {
  /** 自检时服务进程自己的 PATH。 */
  servicePath: string;
  /** 用户登录 shell 的 PATH；取不到时为 null。 */
  shellPath: string | null;
  findings: ProviderFinding[];
  checkedAt: number;
}

// ---------- 设置 ----------

export type NotificationKind = 'approval' | 'question' | 'ready' | 'failed' | 'quota';
export const TELEMETRY_ITEMS = ['version', 'operatingSystem', 'usageCounts', 'featureUsage', 'crashReports'] as const;
export type TelemetrySwitch = (typeof TELEMETRY_ITEMS)[number];

/** 仅本机逐项授权后可导出。未选择的字段完全省略，无事件明细、设备标识和时间戳。 */
export interface TelemetrySnapshot {
  schemaVersion: 1;
  version?: string;
  operatingSystem?: string;
  usageCounts?: { threadsCreated: number; turnsStarted: number };
  featureUsage?: { approvalsRequested: number; questionsAsked: number; checkpointsSaved: number };
  crashReports?: { uncaughtExceptions: number; unhandledRejections: number };
}
export type WorktreeCleanup = 'ask' | 'autoOnMerge' | 'keepDays';
/** 仅在已选择“保留若干天”但未指定天数时使用。 */
export const DEFAULT_WORKTREE_KEEP_DAYS = 30;

/** 本地时间，`HH:MM`。 */
export interface QuietHours {
  enabled: boolean;
  start: string;
  end: string;
}

/**
 * 环境级设置：存在这台机器的数据目录里，所有设备连上来看到的是同一份（FR-OPS-01）。
 * 服务端只保存并校验这一份。不可用的目标不回落（FR-OPS-02）。
 */
export interface EnvironmentSettings {
  /** 新线程的默认运行模式，默认监督（FR-PRM-02）。改动要二次确认。 */
  defaultMode: PermissionMode;
  /** 保持主机唤醒，默认关闭；开启后在接通电源时阻止休眠（FR-ENV-04）。 */
  keepAwake: boolean;
  /** 允许从其他设备访问，默认关闭；开启必须由用户显式操作（FR-ENV-05）。 */
  networkAccess: boolean;
  newThreadsUseWorktree: boolean;
  worktreeCleanup: WorktreeCleanup;
  keepDays: number | null;
  /** 会话闲置多久后回收提供方进程，毫秒；null 表示不回收（FR-THR-08）。 */
  idleReclaimMs: number | null;
  notifications: {
    enabled: boolean;
    kinds: Record<NotificationKind, boolean>;
    /** 仅通用内容：线程标题与项目名不发送到任何推送服务（FR-NTF-08）。 */
    privacyMode: boolean;
    quietHours: QuietHours;
  };
  /** 默认全关，本机逐项可见。远程连接返回全关，不披露主机授权（FR-SEC-06、DP-9）。 */
  telemetry: Record<TelemetrySwitch, boolean>;
}

/** 服务端逐键合并通知设置。旧窗口保存单个开关时不得带回旧的隐私选项。 */
export type EnvironmentSettingsPatch = Partial<Omit<EnvironmentSettings, 'telemetry' | 'notifications'>> & {
  notifications?: Partial<Pick<EnvironmentSettings['notifications'], 'enabled' | 'privacyMode'>> & {
    kinds?: Partial<Record<NotificationKind, boolean>>;
    quietHours?: Partial<QuietHours>;
  };
};

/** 设备级设置：只存在这台设备上，换一台设备是另一份（FR-OPS-01）。服务端不保存、不同步。 */
export interface DeviceSettings {
  locale: 'zh-CN' | 'en';
  theme: 'system' | 'light' | 'dark';
  diffLayout: 'unified' | 'split';
  colorBlindFriendly: boolean;
  paletteShortcut: boolean;
  /** 已打开页面发出的本机提醒，只能进一步限制主机规则。独立的 Web Push 订阅不受影响。 */
  pageNotifications: 'follow' | 'silent' | 'off';
  pageQuietHours: QuietHours;
}

/** 界面上合并呈现的那一份：环境级在前台，设备级各管各的。 */
export type Settings = EnvironmentSettings & DeviceSettings;

export const DEFAULT_ENVIRONMENT_SETTINGS: Readonly<EnvironmentSettings> = {
  defaultMode: 'supervised',
  keepAwake: false,
  networkAccess: false,
  newThreadsUseWorktree: false,
  worktreeCleanup: 'ask',
  keepDays: null,
  idleReclaimMs: 30 * 60_000,
  notifications: {
    enabled: true,
    kinds: { approval: true, question: true, ready: true, failed: true, quota: true },
    privacyMode: false,
    quietHours: { enabled: false, start: '22:00', end: '08:00' },
  },
  telemetry: { version: false, operatingSystem: false, usageCounts: false, featureUsage: false, crashReports: false },
};

// ---------- 诊断与用量 ----------

export type DiagnosticStageStatus = 'ok' | 'failed' | 'skipped' | 'unknown';

export interface DiagnosticStage {
  id: string;
  label: string;
  status: DiagnosticStageStatus;
  detail: string | null;
  /** 首个失败阶段给出的修复动作（FR-OPS-09）。 */
  fix: string | null;
}

export interface DiagnosticsReport {
  generatedAt: number;
  stages: DiagnosticStage[];
  providers: ProviderFinding[];
  /** 已经脱敏的近期错误：不含令牌、密钥与本机路径以外的隐私（FR-SEC-03）。 */
  recentErrors: { at: number; message: string }[];
}

export interface UsageRow {
  label: string;
  provider?: string;
  model: string;
  /** 输入已包含缓存读取与写入，不能再把下面两项相加。 */
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  /** 缓存写入中保留一小时的部分。 */
  cacheWrite1hTokens?: number;
  contextUsedPct?: number | null;
  priceSource?: 'builtin' | 'custom' | 'unknown';
  /** API 等价估算，缺少匹配价格时为 null（FR-USE-01）。 */
  estCostUsd: number | null;
}

export interface UsageLimit {
  label: string;
  usedPct: number;
  resetAt: number | null;
}

export interface UsageSummary {
  retentionDays?: number;
  byProvider: UsageRow[];
  limits: UsageLimit[];
  source?: 'marina' | 'history';
  scans?: UsageScan[];
  /** 只有本机明确查询授权历史时才对账。按会话比对，响应不带会话标识。 */
  drift?: UsageDrift[];
  truncated?: boolean;
}

export type HistoryProvider = 'codex' | 'claude';
export interface UsageDrift {
  provider: HistoryProvider;
  model: string;
  metric: 'input' | 'output';
  marinaTokens: number;
  historyTokens: number;
}
export interface UsageScan {
  provider: HistoryProvider;
  files: number;
  skipped: number;
  truncated: boolean;
  missing: boolean;
}
/** 每百万个令牌的美元单价。未指定缓存价格时使用普通输入价格。 */
export interface UsageRates { input: number; output: number; cached?: number; cacheWrite?: number }
export interface UsagePrice extends UsageRates { provider: string; model: string }
export interface UsageSettings {
  retentionDays?: number;
  history: Record<HistoryProvider, boolean | null>;
  prices: UsagePrice[];
}
export type UsageChange =
  | { kind: 'retention'; days: number }
  | { kind: 'history'; provider: HistoryProvider; allowed: boolean }
  | { kind: 'price'; provider: string; model: string; price: UsageRates | null };

/** FR-OPS-05 用调用发生时刻和流内序号翻页，加载更多时新活动不会挤掉旧项。 */
export interface ActivityCursor { at: number; threadId: string; seq: number }
export interface ActivityEntry extends ActivityCursor {
  threadTitle: string;
  name: string;
  kind: 'tool' | 'command';
  /** 仅允许展示的命令文本。工具输入、输出和敏感参数不随活动页返回。 */
  command: string | null;
  status: 'pending' | 'ok' | 'failed' | 'unknown';
  durationMs: number | null;
  durationSource: 'reported' | 'observed' | null;
}
export interface ActivityQuery {
  since?: number;
  threadId?: string;
  kind?: ActivityEntry['kind'];
  limit?: number;
  before?: ActivityCursor;
}
export interface ActivityPage { items: ActivityEntry[]; next: ActivityCursor | null }
