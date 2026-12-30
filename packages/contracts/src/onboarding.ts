/**
 * 首启向导在线上的形状（FR-INS-03、04、05）。
 * 状态机与文案在 @marina/onboarding-core 里；这里只是它能发给界面的那部分，方法见 methods.ts。
 */

export interface Localized {
  readonly zh: string;
  readonly en: string;
}

/** 向导的四步：告知 → 扫描智能体 → 打开或克隆项目 → 发出第一条消息。 */
export const FIRST_RUN_STEPS = ['disclose', 'scan', 'project', 'firstMessage'] as const;
export type FirstRunStep = (typeof FIRST_RUN_STEPS)[number];
export type StepStatus = 'pending' | 'done' | 'skipped';

export interface StepState {
  status: StepStatus;
  reason: string | null;
  at: number | null;
}

export type AgentCheckStatus = 'installed' | 'notInstalled' | 'notLoggedIn' | 'notOnPath' | 'overrideInvalid' | 'unsupportedVersion' | 'unknown';

export interface AgentCheckResult {
  id: string;
  label: string;
  binary: string;
  status: AgentCheckStatus;
  version: string | null;
}

/** ready 有能用的；needsLogin 装了但没登录；loginUnknown 登录状态未知；notOnPath 不在搜索路径里；noAgents 一个都没装。 */
export type ScanOutcome = 'ready' | 'needsLogin' | 'loginUnknown' | 'notOnPath' | 'unsupportedVersion' | 'noAgents';

export interface AgentGuide {
  url: string;
  /** reachable 已确认可达；unverified 没法确认；none 没有可用的官方地址，界面不得留空链接。 */
  status: 'reachable' | 'unverified' | 'none';
}

export interface AgentGuidanceItem {
  id: string;
  label: string;
  install: AgentGuide;
}

export interface ScanSummary {
  agents: AgentCheckResult[];
  outcome: ScanOutcome;
  /** 能直接用的智能体标识。 */
  usable: string[];
  /** 有本机可执行文件和适配器，登录状态未确认。只能由用户主动选用。 */
  selectable?: string[];
  /** 没装的，带官方安装指引（FR-INS-04）。 */
  guidance: AgentGuidanceItem[];
  /** 一个受支持的智能体都没装时，仍然可以用“通用终端”。 */
  genericTerminal: true;
}

export interface FirstRunState {
  version: 1;
  startedAt: number;
  finishedAt: number | null;
  steps: Record<FirstRunStep, StepState>;
  scan: ScanSummary | null;
  project: { path: string | null; source: 'opened' | 'cloned' | null };
  firstMessage: { threadId: string | null; driver: string | null };
}

export type DisclosureId = 'dataLocation' | 'noTelemetry' | 'howToExit';

/** 首启告知的一条（FR-INS-05）：数据存哪里、默认不上报任何使用数据、如何完全退出。正文由服务端生成后下发。 */
export interface DisclosureItem {
  id: DisclosureId;
  title: Localized;
  body: Localized;
}

/** onboarding.get 的结果。state 为 null 表示向导还没开始。 */
export interface OnboardingView {
  /** 在同一环境的不同页面间核对进度，防止覆盖更新。 */
  revision: number;
  /** 只允许新环境的本机首页自动打开向导。 */
  automatic: boolean;
  /** 仅在明确选择临时线程时使用。 */
  workingDirectory: string;
  terminal: boolean;
  /** 线程已成功创建，发送回执仍未取得时供人工续接。 */
  pendingThreadId: string | null;
  state: FirstRunState | null;
  /** 下一步该做什么；向导做完时为 null。 */
  next: FirstRunStep | null;
  disclosure: DisclosureItem[];
}

export interface OpenedProjectView {
  /** 项目的标识，之后新建线程时作为 projectRoot 传回的是它的根目录。 */
  id: string;
  path: string;
  name: string;
  /** 项目根是否放着 marina.json（FR-WS-08）。 */
  hasMarinaConfig: boolean;
}

export interface FolderList {
  path: string;
  parent: string | null;
  folders: string[];
  more: boolean;
}
