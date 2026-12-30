import type { WorkspaceFileMethods } from './files.ts';
import type { TriggerMethods } from './triggers.ts';
import type { ImMethods } from './im.ts';
import type { RaceMethods } from './race.ts';
import type { DelegationMethods } from './delegation.ts';
import type { BrowserPush, Notice, PushStatus } from './notifications.ts';
import type { ProviderSwitchPreview, ProviderTarget, SwitchMessage } from './provider-switch.ts';
import type { GitDraftStyle, GitPreferencesSnapshot, ProjectGitPreferences } from './git-preferences.ts';
import type { ProviderChoice, ProviderInstanceCheck, ProviderInstanceList, ProviderInstanceSettings, ProviderSaveParams } from './provider-instances.ts';
/**
 * 方法表（§8.6 及其后的补充）。
 *
 * 两处定义，方法名由编译器强制一致：
 * - RpcMethods：每个方法的参数与结果。
 * - METHOD_META：每个方法所需的作用域、鉴权级别、是否按线程限制。服务端逐方法校验时直接用它。
 *
 * 鉴权级别（只对远程监听上的连接有意义；本机回环连接始终持有全部作用域）：
 * - public：任何人都能调，不带凭据。
 * - bootstrap：用请求体里的一次性凭据换取会话或票据（配对码、长效令牌）。这是远程连接握手前唯一能调的一类。
 * - session：必须来自握手通过、作用域足够的连接。
 *
 * 标了“未接线”的方法类型已定，服务端在接进对应模块之前返回 not_implemented。
 */
import type { PermissionMode, ProviderCapabilities, ProjectInfo, ThreadSummary, ThreadWait } from './thread.ts';
import type { Scope, DeviceRole } from './scopes.ts';
import type { ThreadEvent } from './events.ts';
import type { InboxKind, InboxListing, InboxResponse } from './inbox.ts';
import type { Accepted } from './command.ts';
import type {
  ActivityQuery, ActivityPage, DiagnosticsReport,
  DiscoveryReport,
  ProviderPath,
  EnvDescriptor,
  EnvStatus,
  EnvironmentSettings,
  EnvironmentSettingsPatch,
  TelemetrySnapshot,
  TelemetrySwitch,
  UsageSummary,
  UsageSettings,
  UsageChange,
} from './environment.ts';
import type {
  DeviceInfo,
  GuestGrantView,
  PairingGrantView,
  RedeemResultView,
  SessionInfo,
  TicketGrantView,
} from './remote.ts';
import type { GuideStep, ChangePackage, Checkpoint, WorktreeInfo, WorktreeInstallation, Annotation, AnnotationInput, DiffSource, PullRequest, PrWatchStatus, AutoMergeStatus } from './review.ts';
import type { FolderList, OnboardingView, OpenedProjectView, ScanSummary } from './onboarding.ts';
import type { ForegroundState, SessionPorts, TerminalRecord, ThreadTerminals } from './terminal.ts';

type NoParams = Record<string, never>;
export type MethodAccess = 'public' | 'bootstrap' | 'session';

interface MethodMeta {
  scopes: readonly Scope[];
  access: MethodAccess;
  /** 为 true 的方法带 threadId（或能推出线程的 itemId）：访客会话只能触及被分享的那一个线程（FR-RMT-10）。 */
  threadScoped: boolean;
}

export const METHOD_META = {
  // ---------- 环境 ----------
  'provider.adapters': { scopes: ['provider:read'], access: 'session', threadScoped: false },
  'provider.instances': { scopes: ['provider:read'], access: 'session', threadScoped: false },
  'provider.instanceSettings': { scopes: ['provider:read', 'settings:write'], access: 'session', threadScoped: false },
  'provider.saveInstance': { scopes: ['provider:read', 'settings:write'], access: 'session', threadScoped: false },
  'provider.removeInstance': { scopes: ['provider:read', 'settings:write'], access: 'session', threadScoped: false },
  'provider.probeInstance': { scopes: ['provider:read', 'settings:write'], access: 'session', threadScoped: false },
  'provider.signInCommand': { scopes: ['provider:read', 'settings:write'], access: 'session', threadScoped: false },
  'env.status': { scopes: ['env:read'], access: 'session', threadScoped: false },
  'env.describe': { scopes: [], access: 'public', threadScoped: false },
  'env.pair.create': { scopes: ['session:manage'], access: 'session', threadScoped: false },
  'env.pair.redeem': { scopes: [], access: 'bootstrap', threadScoped: false },
  'env.pair.claim': { scopes: [], access: 'bootstrap', threadScoped: false },
  'session.ticket': { scopes: [], access: 'bootstrap', threadScoped: false },
  /** 远程连接的握手最后一步：把一次性票据交出去，换回这条连接对应的会话。 */
  'session.open': { scopes: [], access: 'bootstrap', threadScoped: false },
  'session.list': { scopes: ['session:manage'], access: 'session', threadScoped: false },
  'session.revoke': { scopes: ['session:manage'], access: 'session', threadScoped: false },
  'session.revokeDevice': { scopes: ['session:manage'], access: 'session', threadScoped: false },
  'session.revokeAll': { scopes: ['session:manage'], access: 'session', threadScoped: false },
  'session.updateDevice': { scopes: ['session:manage'], access: 'session', threadScoped: false },
  'session.approveDevice': { scopes: ['session:manage'], access: 'session', threadScoped: false },
  'session.rejectDevice': { scopes: ['session:manage'], access: 'session', threadScoped: false },
  'session.narrow': { scopes: [], access: 'session', threadScoped: false },
  'guest.create': { scopes: ['guest:create'], access: 'session', threadScoped: true },
  'guest.close': { scopes: ['guest:create'], access: 'session', threadScoped: false },

  // ---------- 项目与工作区 ----------
  'project.folders': { scopes: ['env:read', 'thread:write'], access: 'session', threadScoped: false },
  'project.list': { scopes: ['env:read'], access: 'session', threadScoped: false },
  'project.open': { scopes: ['thread:write'], access: 'session', threadScoped: false },
  'project.approveCommand': { scopes: ['thread:write'], access: 'session', threadScoped: false },
  // 文件面板只读，但读取整个目录需要控制权限。单线程访客不开放。
  'workspace.files': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'workspace.preview': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'workspace.installInfo': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'workspace.revokeInstall': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: true },
  'workspace.create': { scopes: ['thread:write'], access: 'session', threadScoped: true },

  // ---------- 线程 ----------
  'thread.board': { scopes: ['thread:read'], access: 'session', threadScoped: false },
  'thread.moveCard': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: false },
  'thread.list': { scopes: ['thread:read'], access: 'session', threadScoped: false },
  'issue.search': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: false },
  'issue.list': { scopes: ['thread:read'], access: 'session', threadScoped: false },
  'thread.issue': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: true },
  'trigger.list': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'trigger.preview': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'trigger.save': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'trigger.setEnabled': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'trigger.decide': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'trigger.remove': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'im.diagnose': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'im.list': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'im.save': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'im.remove': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'im.retry': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'im.inspectOffline': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'im.resolveOffline': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'im.setupReceiver': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'race.list': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'race.create': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'race.compare': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'race.publishPlan': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'race.publish': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'race.cancelPublish': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'delegation.list': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'delegation.create': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'delegation.control': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'delegation.link': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'delegation.lookupLink': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'delegation.message': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'thread.get': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'thread.sideChats': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'thread.createSide': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'thread.create': { scopes: ['thread:write'], access: 'session', threadScoped: false },
  'thread.subscribe': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'thread.history': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'thread.unsubscribe': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'thread.send': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'thread.previewSwitch': { scopes: ['thread:read', 'thread:write', 'provider:read', 'terminal:operate'], access: 'session', threadScoped: true },
  'thread.switchProvider': { scopes: ['thread:read', 'thread:write', 'provider:read', 'terminal:operate'], access: 'session', threadScoped: true },
  'thread.steer': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'thread.respond': { scopes: ['thread:write'], access: 'session', threadScoped: true },
  'thread.stop': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'thread.goal': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'thread.setMode': { scopes: ['thread:write'], access: 'session', threadScoped: true },
  'thread.archive': { scopes: ['thread:write'], access: 'session', threadScoped: true },
  'thread.resize': { scopes: ['terminal:operate'], access: 'session', threadScoped: true },
  'thread.pin': { scopes: ['thread:write'], access: 'session', threadScoped: true },
  'thread.wait': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: true },
  'thread.retry': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'thread.followUp.cancel': { scopes: ['thread:write'], access: 'session', threadScoped: true },

  // ---------- 终端与检查点 ----------
  'terminal.input': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'terminal.snapshot': { scopes: ['terminal:operate'], access: 'session', threadScoped: true },
  /** 用户终端（FR-TRM-01）。开、写、改大小、关等于在线程里执行命令，所以要“写线程”加“操作终端”两个作用域。 */
  'terminal.open': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'terminal.detach': { scopes: ['terminal:operate'], access: 'session', threadScoped: true },
  'terminal.close': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'terminal.list': { scopes: ['terminal:operate'], access: 'session', threadScoped: true },
  'terminal.write': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'terminal.resize': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'terminal.foreground': { scopes: ['terminal:operate'], access: 'session', threadScoped: true },
  'terminal.ports': { scopes: ['terminal:operate'], access: 'session', threadScoped: true },
  'checkpoint.list': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'checkpoint.retry': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'checkpoint.revert': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: true },

  // ---------- 待办 ----------
  'notification.list': { scopes: ['thread:read'], access: 'session', threadScoped: false },
  'notification.ack': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: false },
  'push.status': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: false },
  'push.configure': { scopes: ['settings:write', 'session:manage'], access: 'session', threadScoped: false },
  'push.subscribe': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: false },
  'push.unsubscribe': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: false },
  'inbox.list': { scopes: ['thread:read'], access: 'session', threadScoped: false },
  'inbox.resolve': { scopes: ['thread:write'], access: 'session', threadScoped: true },
  'inbox.snooze': { scopes: ['thread:write'], access: 'session', threadScoped: true },
  'inbox.unsnooze': { scopes: ['thread:write'], access: 'session', threadScoped: true },
  'inbox.dismiss': { scopes: ['thread:write'], access: 'session', threadScoped: true },

  // ---------- 变更包与 Git（已接入差异、批注、暂存和本地提交） ----------
  'change.verify': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'change.guide': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'change.describe': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'change.get': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'change.resolveAnnotation': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: true },
  'change.annotate': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: true },
  'change.previewAnnotations': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'change.sendAnnotations': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.preferences': { scopes: ['env:read'], access: 'session', threadScoped: false },
  'git.savePreferences': { scopes: ['settings:write'], access: 'session', threadScoped: false },
  'git.unstage': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.stage': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.commit': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.prWatch': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.previewSquash': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.prRead': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.prPrompt': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.prAsk': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.prDraft': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.prPreview': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.prApply': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.autoMerge': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.mergePr': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.refreshPr': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.previewRepair': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.sendRepair': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.publishPlan': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.cancelPublish': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.push': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.createPr': { scopes: ['thread:read', 'thread:write', 'terminal:operate'], access: 'session', threadScoped: true },
  'git.worktrees': { scopes: ['thread:read'], access: 'session', threadScoped: false },
  'git.cleanupWorktree': { scopes: ['thread:read', 'thread:write'], access: 'session', threadScoped: true },

  // ---------- 设置、诊断、用量 ----------
  'settings.get': { scopes: ['env:read'], access: 'session', threadScoped: false },
  'settings.update': { scopes: ['settings:write'], access: 'session', threadScoped: false },
  'telemetry.configure': { scopes: ['settings:write'], access: 'session', threadScoped: false },
  'telemetry.export': { scopes: ['settings:write'], access: 'session', threadScoped: false },
  'provider.paths': { scopes: ['provider:read', 'settings:write'], access: 'session', threadScoped: false },
  'provider.setPath': { scopes: ['provider:read', 'settings:write'], access: 'session', threadScoped: false },
  'provider.discover': { scopes: ['provider:read'], access: 'session', threadScoped: false },
  'activity.list': { scopes: ['thread:read'], access: 'session', threadScoped: true },
  'diagnostics.run': { scopes: ['env:read'], access: 'session', threadScoped: false },
  'usage.summary': { scopes: ['provider:read'], access: 'session', threadScoped: false },
  'usage.settings': { scopes: ['provider:read', 'settings:write'], access: 'session', threadScoped: false },
  'usage.configure': { scopes: ['provider:read', 'settings:write'], access: 'session', threadScoped: false },

  // ---------- 本机首启向导 ----------
  'onboarding.folders': { scopes: ['env:read', 'thread:write'], access: 'session', threadScoped: false },
  'onboarding.dismiss': { scopes: ['thread:write'], access: 'session', threadScoped: false },
  'onboarding.back': { scopes: ['thread:write'], access: 'session', threadScoped: false },
  'onboarding.get': { scopes: ['env:read'], access: 'session', threadScoped: false },
  'onboarding.acknowledge': { scopes: ['thread:write'], access: 'session', threadScoped: false },
  'onboarding.scan': { scopes: ['env:read', 'provider:read', 'thread:write'], access: 'session', threadScoped: false },
  'onboarding.openProject': { scopes: ['thread:write'], access: 'session', threadScoped: false },
  'onboarding.cloneProject': { scopes: ['thread:write'], access: 'session', threadScoped: false },
  'onboarding.skipProject': { scopes: ['thread:write'], access: 'session', threadScoped: false },
  'onboarding.firstMessage': { scopes: ['thread:write', 'terminal:operate'], access: 'session', threadScoped: false },
} satisfies Record<string, MethodMeta>;

/** 新建线程的参数。两种起法：关联项目并用提供方实例；或者直接给驱动与命令（通用终端、自定义命令）。 */
export interface ThreadCreateParams {
  issue?: string;
  /** 幂等标识。断线重试时带同一个值，就不会建出两个线程。 */
  commandId?: string;
  title?: string;
  /** 项目根目录；省略则是临时线程（FR-THR-02）。 */
  projectRoot?: string;
  /** 临时线程的工作目录。没有 projectRoot 时必填。 */
  cwd?: string;
  /** 提供方实例（FR-PRV-03）。 */
  providerInstanceId?: string;
  /** 直接指定驱动与命令。没有提供方实例时用它。 */
  driverId?: string;
  command?: string[];
  env?: Record<string, string>;
  model?: string;
  effort?: string;
  /** 运行模式，默认监督（FR-PRM-02）。 */
  mode?: PermissionMode;
  /** 在项目根运行，还是新建工作树（FR-WS-01）。 */
  worktree?: 'root' | 'new';
  /** 项目的安装命令会触发 Git hooks 时，是否已经由人确认过（FR-PRM-07）。 */
  allowHooks?: boolean;
}

export interface PageParams {
  threadId: string;
  fromSeq?: number;
  limit?: number;
}

export interface Page {
  events: ThreadEvent[];
  hasMore: boolean;
}

export type RepairSelection = {
  threadId: string;
  snapshotId: string;
  comments: number[];
  checks: number[];
  locale: 'zh' | 'en';
};

export type PrText = { title: string; body: string; version: string; editable: boolean };
export type PrEdit = { action: 'comment'; body: string } | { action: 'update'; title: string; body: string };
export type PrContext = { threadId: string; snapshotId: string; version: string };
export type PrRequest = PrContext & { action: PrEdit['action']; instruction: string; locale: 'zh' | 'en' };
export type PrDraft = { state: 'none' | 'waiting' | 'invalid' } | { state: 'ready'; edit: PrEdit };

export type ReviewTarget = {
  threadId: string;
  source: DiffSource;
  baseBranch?: string;
  expectedHash: string;
};

export interface LinkedIssue {
  provider: 'github' | 'gitlab' | 'jira' | 'linear';
  host: string;
  key: string;
  url: string;
}

export interface RpcMethods extends WorkspaceFileMethods, DelegationMethods, RaceMethods, ImMethods, TriggerMethods {
  'issue.search': {
    params: { provider: LinkedIssue['provider']; project: string; query: string; cursor?: string };
    result: { issues: (LinkedIssue & { title: string; state: string })[]; next?: string; incomplete: boolean };
  };
  'issue.list': { params: NoParams; result: { issues: (LinkedIssue & { threadId: string; title: string })[] } };
  'thread.issue': { params: { threadId: string; action: 'add' | 'remove'; issue: string }; result: { issues: LinkedIssue[] } };
  // ---------- 环境 ----------
  'provider.adapters': { params: NoParams; result: { adapters: { id: string; capabilities: ProviderCapabilities }[] } };
  'provider.instances': { params: NoParams; result: { instances: ProviderChoice[] } };
  'provider.instanceSettings': { params: NoParams; result: ProviderInstanceList };
  'provider.saveInstance': { params: ProviderSaveParams; result: { instance: ProviderInstanceSettings } };
  'provider.removeInstance': { params: { id: string; expectedUpdatedAt: number }; result: NoParams };
  'provider.probeInstance': { params: { id: string; refresh?: boolean }; result: ProviderInstanceCheck };
  'provider.signInCommand': { params: { id: string; expectedUpdatedAt: number }; result: { command: string } };
  'env.status': { params: NoParams; result: EnvStatus };
  'env.describe': { params: NoParams; result: EnvDescriptor };
  'env.pair.create': {
    params: {
      scopes?: Scope[];
      role?: DeviceRole;
      /** 兑换之后还要等已有设备上的用户批准（FR-RMT-12）。 */
      requireApproval?: boolean;
      /** 用来拼配对链接的基地址；省略时结果里的 url 为 null。 */
      baseUrl?: string;
    };
    result: PairingGrantView;
  };
  'env.pair.redeem': {
    params: { code: string; device: { name: string; publicKey: string } };
    result: RedeemResultView;
  };
  /** 待审批的设备被批准之后，用认领凭据换取正式令牌（FR-RMT-12）。 */
  'env.pair.claim': { params: { pendingToken: string }; result: RedeemResultView };
  /** 用长效令牌加设备证明换取短时票据。令牌放在请求体里，不进 URL（FR-RMT-07）。 */
  'session.ticket': {
    params: { token: string; proof?: { nonce: string; issuedAt: number; signature: string } };
    result: TicketGrantView;
  };
  /**
   * 握手最后一步：把一次性票据交给服务端（票据只在请求帧里，不进 URL，也不进日志），换回这条连接对应的会话。
   * 成功之后这条连接按该会话鉴权，服务端会紧接着再发一次 hello，带上这条连接真正的作用域与会话标识；
   * 客户端以第二次 hello 为准。票据一次性，用错或过期都是 RPC 错误，连接保持未鉴权。
   */
  'session.open': { params: { ticket: string }; result: { session: SessionInfo } };
  'session.list': { params: NoParams; result: { devices: DeviceInfo[]; sessions: SessionInfo[] } };
  'session.revoke': { params: { sessionId: string }; result: Accepted };
  'session.revokeDevice': { params: { deviceId: string }; result: Accepted };
  'session.revokeAll': { params: NoParams; result: Accepted };
  /** 调整设备的角色或作用域，不能超过配对时授予的范围（FR-RMT-19）。 */
  'session.updateDevice': {
    params: { deviceId: string; role?: DeviceRole; scopes?: Scope[] };
    result: { device: DeviceInfo };
  };
  'session.approveDevice': { params: { deviceId: string }; result: { device: DeviceInfo } };
  'session.rejectDevice': { params: { deviceId: string }; result: Accepted };
  /** 会话收窄自己的作用域。只能收窄，不能放大（FR-RMT-05）。 */
  'session.narrow': { params: { sessionId: string; scopes: Scope[] }; result: { session: SessionInfo } };
  /** 创建只读访客链接，只能看一个线程（FR-RMT-10）。 */
  'guest.create': { params: { threadId: string; ttlMs?: number }; result: GuestGrantView };
  'guest.close': { params: { id: string }; result: Accepted };

  // ---------- 项目与工作区 ----------
  /** 仅主机上主动打开的文件夹选择器，按层返回可见目录名。 */
  'project.folders': { params: { path?: string; search?: string; offset?: number }; result: FolderList };
  'project.list': { params: NoParams; result: { projects: ProjectInfo[] } };
  /** 把一个已存在的目录登记为项目。 */
  'project.open': { params: { path: string }; result: { project: ProjectInfo } };
  /** 批准项目在 marina.json 里声明的一条命令。只有在人批准其确切内容后它才会执行，且每次执行前重新校验（FR-WS-08）。命令按原样的参数数组传，不经 shell 拆分。 */
  'project.approveCommand': {
    params: { projectRoot: string; kind: 'install' | 'verify'; command: string[]; threadId?: string; expectedVersion?: string };
    result: Accepted;
  };
  /** 只读，无需执行命令即可在本机查看。 */
  'workspace.installInfo': { params: { threadId: string }; result: WorktreeInstallation };
  /** 只撤回所见项目的这组安装参数，不影响验证命令和其他批准。 */
  'workspace.revokeInstall': {
    params: { threadId: string; command: string[]; expectedVersion: string };
    result: NoParams;
  };
  /** 给一个线程建工作树并跑安装（未接线）。 */
  'workspace.create': {
    params: { threadId: string; commandId?: string };
    result: { path: string; status: 'ready' | 'installing' | 'awaiting-approval'; message: string | null };
  };

  // ---------- 线程 ----------
  'thread.board': { params: { archived?: boolean }; result: import('./board.ts').ThreadBoardView };
  'thread.moveCard': { params: import('./board.ts').MoveBoardCard; result: import('./board.ts').ThreadBoardView };
  'thread.list': { params: { includeArchived?: boolean }; result: { threads: ThreadSummary[] } };
  'thread.get': { params: { threadId: string }; result: { thread: ThreadSummary; work?: import('./thread.ts').ThreadWork; issues?: LinkedIssue[]; pr?: PullRequest } };
  'thread.sideChats': {
    params: { threadId: string };
    result: { threads: ThreadSummary[]; canCreate: boolean; canChooseMode?: boolean; canChooseAgent?: boolean };
  };
  'thread.createSide': {
    params: { threadId: string; commandId: string; title: string;
      driverId: string; instanceId: string | null; model: string | null; effort: string | null;
      /** 外层字段仍核对主对话的当前身份。仅这里可以明确选择不同的侧聊智能体。 */
      agent?: { driverId: string; instanceId: string | null; model: string | null; effort?: string };
      /** 没有明确选择时使用监督模式，不继承主对话的授权。 */
      mode?: PermissionMode; confirmFullAccess?: true };
    result: { thread: ThreadSummary; warning: string | null };
  };
  'thread.create': {
    params: ThreadCreateParams;
    result: { thread: ThreadSummary; commandId: string; warning: string | null };
  };
  /** 从游标开始重放事件，随后持续推送新事件。 */
  'thread.subscribe': { params: PageParams; result: Page };
  /** 只读历史，不订阅。 */
  'thread.history': { params: PageParams; result: Page };
  'thread.unsubscribe': { params: { threadId: string }; result: NoParams };
  'thread.previewSwitch': { params: { threadId: string; target: ProviderTarget }; result: ProviderSwitchPreview };
  'thread.switchProvider': { params: SwitchMessage & { clientMessageId: string }; result: Accepted };
  'thread.send': {
    params: {
      threadId: string;
      text: string;
      /** 只打开 PTY，不按回车。仅可与空 text 一起使用。 */
      startOnly?: true;
      workMode?: import('./thread.ts').WorkMode;
      approvedPlan?: string;
      /** 幂等标识（FR-THR-14）。重试时带同一个值；省略时由服务端生成，那样就没有重试保护。 */
      clientMessageId?: string;
      /** 省略是正常发送；steer 引导当前回合；queue 排到下一回合（FR-THR-12）。 */
      followUp?: 'steer' | 'queue';
      /** 附件的标识。附件存放在项目目录之外（FR-WS-09）。 */
      attachments?: string[];
      files?: { name: string; base64: string }[];
      mentions?: string[];
      model?: string;
      /** 省略沿用本对话的强度，null 恢复提供方默认。 */
      effort?: string | null;
    };
    result: Accepted;
  };
  'thread.steer': { params: { threadId: string; text: string; clientMessageId?: string }; result: Accepted };
  'thread.respond': {
    params: { threadId: string; requestId: string; response: InboxResponse; commandId?: string };
    result: Accepted;
  };
  'thread.stop': { params: { threadId: string; commandId?: string }; result: Accepted };
  'thread.goal': {
    params: { threadId: string; action: import('./thread.ts').GoalAction; expectedVersion: string; commandId: string };
    result: Accepted;
  };
  'thread.setMode': {
    params: { threadId: string; mode: PermissionMode; commandId?: string };
    result: Accepted & { mode: PermissionMode };
  };
  'thread.archive': {
    params: { threadId: string; archived?: boolean; keepWorktree?: boolean; expectedCleanup?: string; commandId?: string };
    result: Accepted;
  };
  'thread.resize': { params: { threadId: string; cols: number; rows: number }; result: Accepted };
  'thread.pin': { params: { threadId: string; pinned: boolean; commandId?: string }; result: Accepted };
  'thread.wait': { params: ThreadWait & { commandId?: string }; result: Accepted };
  'thread.retry': { params: { threadId: string; commandId?: string; expectedLastSeq?: number }; result: Accepted };
  'thread.followUp.cancel': { params: { threadId: string; commandId?: string }; result: Accepted };

  // ---------- 终端与检查点 ----------
  /** 读当前活着的会话的终端滚屏内容。进程结束后缓冲区即失效，历史里不保留原始输出（§7.5）。 */
  'terminal.input': {
    params: { threadId: string; data: string; commandId?: string };
    result: Accepted;
  };
  'terminal.snapshot': {
    /** 给 threadId：读智能体终端当前的输出缓冲。给 terminalId：读那一个终端（通常是用户终端）的滚屏。 */
    params: { threadId?: string; terminalId?: string; watch?: boolean; maxBytes?: number };
    result: { dataBase64: string; seq: number; truncated: boolean };
  };
  /** 在线程的工作目录里开一个用户终端，默认起登录 shell。环境是一份干净的，不继承服务进程的环境（FR-PRV-03）。 */
  'terminal.detach': { params: { terminalId: string }; result: NoParams };
  'terminal.open': { params: { threadId: string; reuse?: boolean; cols?: number; rows?: number; commandId?: string }; result: { terminal: TerminalRecord } };
  /** 关掉一个终端。等宿主报来退出才返回。 */
  'terminal.close': { params: { terminalId: string }; result: Accepted };
  /** 一个线程名下的终端：智能体的那一个与用户开的那些，分开给（FR-TRM-03）。 */
  'terminal.list': { params: { threadId: string }; result: ThreadTerminals };
  /** 往用户终端里写按键。不经消息入口：不补回车，也不做任何转义。对智能体终端请用 terminal.input。 */
  'terminal.write': { params: { terminalId: string; data: string; commandId?: string }; result: Accepted };
  'terminal.resize': { params: { terminalId: string; cols: number; rows: number }; result: Accepted };
  /** 向宿主重新采一次样再回答“前台是谁”（FR-TRM-06）。 */
  'terminal.foreground': { params: { terminalId: string }; result: { foreground: ForegroundState } };
  /** 这个终端的进程树里在监听的 TCP 端口（FR-TRM-05）。查不了时带原因，不给空清单冒充“没有端口”。 */
  'terminal.ports': { params: { terminalId: string }; result: SessionPorts };
  'checkpoint.list': { params: { threadId: string }; result: {
    checkpoints: Checkpoint[];
    pending?: { turnId: string; since: number };
    interrupted?: { checkpointId: string; backupId: string };
  } };
  'checkpoint.retry': { params: { threadId: string; turnId: string; commandId?: string }; result: Accepted };
  'checkpoint.revert': {
    params: { threadId: string; checkpointId: string; expectedVersion?: string; allowShared?: boolean; commandId?: string };
    result: Accepted;
  };

  // ---------- 待办 ----------
  'notification.list': {
    params: { after?: number; before?: number; limit?: number; newestFirst?: boolean; alertsOnly?: boolean };
    result: { records: Notice[]; revision: number; hasMore: boolean };
  };
  'notification.ack': { params: { ids: string[] }; result: { changed: number } };
  'push.status': { params: { id?: string }; result: PushStatus };
  'push.configure': { params: { subject: string | null }; result: PushStatus };
  'push.subscribe': { params: BrowserPush; result: { id: string; created: boolean } };
  'push.unsubscribe': { params: { id: string }; result: NoParams };
  'inbox.list': {
    params: { includeSnoozed?: boolean; kinds?: InboxKind[]; projectRoot?: string };
    result: InboxListing;
  };
  'inbox.resolve': { params: { itemId: string; response: InboxResponse; commandId?: string }; result: Accepted };
  'inbox.snooze': { params: { itemId: string; until: number; commandId?: string }; result: Accepted };
  'inbox.unsnooze': { params: { itemId: string; commandId?: string }; result: Accepted };
  'inbox.dismiss': { params: { itemId: string; commandId?: string }; result: Accepted };

  // ---------- 变更包与 Git（已接入差异、批注、暂存和本地提交） ----------
  'change.verify': { params: { threadId: string; action: 'approveAndRun' | 'run' | 'cancel' | 'revoke'; command?: string[] }; result: NoParams };
  'change.guide': { params: ReviewTarget & { model: string; language: 'en' | 'zh' }; result: { steps: GuideStep[] } };
  'change.describe': { params: ReviewTarget & { style: 'plain' | 'conventional' }; result: { text: string } };
  'change.get': { params: { threadId: string; source: DiffSource; baseBranch?: string }; result: { issues?: LinkedIssue[]; guide?: { steps: GuideStep[]; model?: string }; pkg: ChangePackage; hash: string; branch: string | null; base: string | null; head: string | null; baseBranch: string | null; root: string; remotes?: string[]; draftStyle?: GitDraftStyle; preselectSquash?: true; turn?: { number: number; excluded: number } } };
  'change.resolveAnnotation': { params: ReviewTarget & { annotationId: string; resolved: boolean }; result: NoParams };
  'change.annotate': { params: ReviewTarget & { annotation: AnnotationInput; endLine?: number; commandId: string }; result: { annotation: Annotation } };
  'change.previewAnnotations': { params: ReviewTarget & { annotationIds: string[] }; result: { text: string } };
  'change.sendAnnotations': {
    params: ReviewTarget & { annotationIds: string[]; clientMessageId: string };
    result: Accepted;
  };
  'git.preferences': { params: { projectRoot: string }; result: GitPreferencesSnapshot };
  'git.savePreferences': { params: { projectRoot: string; expectedRevision: number; preferences: ProjectGitPreferences }; result: GitPreferencesSnapshot };
  'git.unstage': { params: { threadId: string; paths: string[]; expectedHash: string }; result: NoParams };
  'git.stage': { params: { threadId: string; paths: string[]; expectedHash: string }; result: NoParams };
  'git.commit': { params: { threadId: string; message: string; expectedHash: string }; result: { commitSha: string } };
  'git.prWatch': {
    params: { threadId: string; url: string; action: 'status' | 'stop' }
      | { threadId: string; url: string; action: 'start'; snapshotId: string; maxWakes: number; maxFailures: number; wakeThreadId?: string };
    result: PrWatchStatus;
  };
  'git.previewSquash': { params: { threadId: string; snapshotId: string; expectedHead: string };
    result: { ticket: string; previewId: string; text: string; removed: string[]; commits: number; identities: string[] } };
  'git.prRead': { params: { threadId: string; snapshotId: string }; result: PrText };
  'git.prPrompt': { params: PrRequest; result: { text: string } };
  'git.prAsk': { params: PrRequest & { clientMessageId: string }; result: Accepted };
  'git.prDraft': { params: PrContext & { action: PrEdit['action'] }; result: PrDraft };
  'git.prPreview': { params: PrContext & { edit: PrEdit }; result: { ticket: string; previewId: string; edit: PrEdit } };
  'git.prApply': { params: { threadId: string; ticket: string }; result: { action: PrEdit['action'] } };
  'git.autoMerge': {
    params: { threadId: string; action: 'start'; snapshotId: string; expectedHead: string; hours: 1 | 4 | 12 | 24; squashTicket?: string }
      | { threadId: string; action: 'status' } | { threadId: string; action: 'cancel'; jobId: string };
    result: AutoMergeStatus;
  };
  'git.mergePr': { params: { threadId: string; snapshotId: string; expectedHead: string; squashTicket?: string }; result: { pr: PullRequest } };
  'git.refreshPr': { params: { threadId: string; url: string }; result: { pr: PullRequest } };
  'git.previewRepair': { params: RepairSelection; result: { text: string } };
  'git.sendRepair': { params: RepairSelection & { clientMessageId: string }; result: Accepted };
  'git.publishPlan': {
    params: { threadId: string; remote: string; expectedHead: string; expectedBranch: string; pr?: { title: string; body: string; base: string; issueUrls?: string[] } };
    result: { ticket: string; destination: string; branch: string; head: string; hooks: string[]; dirty: boolean; prBody?: string };
  };
  'git.cancelPublish': { params: { threadId: string; ticket: string }; result: NoParams };
  'git.push': { params: { threadId: string; ticket: string }; result: { branch: string } };
  'git.createPr': { params: { threadId: string; ticket: string }; result: { pr: PullRequest } };
  'git.worktrees': { params: { threadId?: string }; result: { worktrees: WorktreeInfo[] } };
  'git.cleanupWorktree': { params: { threadId: string; confirm: true; expectedVersion: string }; result: NoParams };

  // ---------- 设置、诊断、用量 ----------
  /** 未声明支持条件更新的旧主机只参与查看，不接收批量修改。 */
  'settings.get': { params: NoParams; result: { settings: EnvironmentSettings; canCheckRule?: true } };
  /** 仅允许本机单项修改。关闭同时删除对应累计值，不追溯过去的事件。 */
  'telemetry.configure': { params: { item: TelemetrySwitch; enabled: boolean }; result: { settings: EnvironmentSettings } };
  'telemetry.export': { params: NoParams; result: TelemetrySnapshot };
  /**
   * 修改环境级设置。含 defaultMode 或 networkAccess 时需要二次确认（FR-PRM-02、FR-ENV-05）：
   * 第一次调用返回 confirmation_required，data 里带 confirmToken；带上它重发才生效。
   */
  'settings.update': {
    params: {
      patch: EnvironmentSettingsPatch;
      confirmToken?: string;
      /** 批量修改时每台只提交一个键；旧值和补丁必须指向同一项线程规则。 */
      expectedRule?: Pick<EnvironmentSettings, 'newThreadsUseWorktree'> | Pick<EnvironmentSettings, 'idleReclaimMs'>;
    };
    result: { settings: EnvironmentSettings };
  };
  'provider.paths': { params: NoParams; result: { entries: ProviderPath[] } };
  'provider.setPath': {
    params: { binary: string; path: string | null; expectedPath: string | null };
    result: { entries: ProviderPath[] };
  };
  'provider.discover': { params: NoParams; result: DiscoveryReport };
  'activity.list': { params: ActivityQuery; result: ActivityPage };
  'diagnostics.run': { params: { clientTime?: number; locale?: 'zh-CN' | 'en' }; result: DiagnosticsReport };
  'usage.summary': { params: { days?: number; source?: 'marina' | 'history' }; result: UsageSummary };
  'usage.settings': { params: NoParams; result: UsageSettings };
  'usage.configure': { params: { change: UsageChange }; result: UsageSettings };

  // ---------- 本机首启向导 ----------
  'onboarding.folders': { params: { path?: string; search?: string; offset?: number }; result: FolderList };
  'onboarding.dismiss': { params: { revision?: number }; result: OnboardingView };
  'onboarding.back': { params: { step: 'scan' | 'project'; revision?: number }; result: OnboardingView };
  'onboarding.get': { params: NoParams; result: OnboardingView };
  /** 用户确认已看到首启告知（FR-INS-05）。 */
  'onboarding.acknowledge': { params: { revision?: number }; result: OnboardingView };
  /** 扫描本机已安装并已登录的智能体（FR-INS-03）。只做被动的存在性与版本检查。 */
  'onboarding.scan': { params: { revision?: number }; result: OnboardingView & { summary: ScanSummary } };
  'onboarding.openProject': { params: { path: string; revision?: number }; result: OnboardingView & { project: OpenedProjectView } };
  'onboarding.cloneProject': {
    params: { remote: string; parentDir: string; ref?: string; depth?: number; revision?: number };
    result: OnboardingView & { project: OpenedProjectView };
  };
  'onboarding.skipProject': { params: { reason: string; revision?: number }; result: OnboardingView };
  'onboarding.firstMessage': {
    params: {
      text: string;
      revision?: number;
      /** 终端会直接执行输入内容，必须显式确认，不能回退为执行用户的自然语言消息。 */
      confirmTerminal?: boolean;
      /** 通用终端用 driverId；也可以指定提供方实例。两者都不给时取扫描结果里第一个能用的。 */
      driverId?: string;
      providerInstanceId?: string;
      projectRoot?: string;
      cwd?: string;
      mode?: PermissionMode;
    };
    result: OnboardingView & { thread: ThreadSummary | null; commandId: string | null };
  };
}

type AssertSameKeys<A extends string, B extends string> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
/** 方法名在两处定义里必须完全一致；不一致时这一行编译不过。 */
export const METHOD_KEYS_MATCH: AssertSameKeys<keyof typeof METHOD_META, keyof RpcMethods> = true;

export type RpcMethodName = keyof RpcMethods;
export type RpcParams<M extends RpcMethodName> = RpcMethods[M]['params'];
export type RpcResult<M extends RpcMethodName> = RpcMethods[M]['result'];
/** 一个方法所需的作用域，字面量类型。 */
export type MethodScopes<M extends RpcMethodName> = (typeof METHOD_META)[M]['scopes'][number];
