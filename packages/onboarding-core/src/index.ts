/**
 * @marina/onboarding-core：首启向导与设置作用域的核心逻辑。
 * 只产出状态、文案和「要做什么」；建线程、发消息、发现智能体都由服务端注入。见 README.md。
 */

export { pick, pickLocale } from './locale.ts';
export type { Locale, Localized } from './locale.ts';

export { KNOWN_AGENTS, NO_GUIDE } from './guidance.ts';
export type { AgentGuide, KnownAgent } from './guidance.ts';

export { runFirstRunScan, triage } from './scan.ts';
export type {
  AgentCheckResult,
  AgentCheckStatus,
  AgentGuidanceItem,
  CheckAgent,
  ScanOutcome,
  ScanSummary,
} from './scan.ts';

export { AGENT_STATUS, GENERIC_TERMINAL_LABEL, SCAN_OUTCOME, STEP_TITLE } from './messages.ts';

export {
  FIRST_RUN_STEPS,
  FirstRunWizard,
  GENERIC_TERMINAL_DRIVER,
  createFirstRun,
  createJsonFileStore,
  isFinished,
  nextStep,
  planFirstMessage,
  reduceFirstRun,
} from './wizard.ts';
export type {
  FirstMessageInput,
  FirstMessagePlan,
  FirstRunAction,
  FirstRunIntent,
  FirstRunState,
  FirstRunStep,
  FirstRunStore,
  StepState,
  StepStatus,
} from './wizard.ts';

export { buildDisclosure } from './disclosure.ts';
export type { DisclosureFacts, DisclosureId, DisclosureItem } from './disclosure.ts';

export { ProjectError, cloneProject, deriveCloneName, openProject, validateRemote } from './project.ts';
export type { CloneOptions, OpenedProject, ProjectErrorCode } from './project.ts';

export {
  DEFAULT_SETTING_SPECS,
  Settings,
  SettingsError,
  SettingsRegistry,
  createMemoryDeviceStore,
  createMemoryEnvironments,
} from './settings.ts';
export type {
  BatchResult,
  DeviceSettingsStore,
  EnvironmentGateway,
  MemoryEnvironments,
  SettingScope,
  SettingSpec,
  SettingsBag,
  SettingsErrorCode,
} from './settings.ts';
