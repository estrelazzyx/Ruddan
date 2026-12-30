/**
 * @marina/delegation-core：委派、任务语义与环境链接的纯逻辑。
 * 不启动进程、不碰数据库、不开网络连接；启动、退出证据、时钟、存储、上线事件都由调用方注入。见 README.md。
 */

export { MODE_LADDER, assertMode, isPermissionMode, modeRank, stricter } from './mode.ts';
export type { PermissionMode } from './mode.ts';

export { BREAKER_THRESHOLD, CompletionInbox, TaskError, TaskLedger, isExitEvidence } from './task.ts';
export type {
  Actor,
  Attempt,
  AttemptState,
  CompletionMessage,
  ExitEvidence,
  LedgerSnapshot,
  Task,
  TaskErrorCode,
  TaskState,
} from './task.ts';

export { Mailboxes } from './mailbox.ts';
export type { Letter, MailMessage, MailboxOptions, SendResult } from './mailbox.ts';

export { DelegationError, DelegationTree, decideApproval, planDelegation } from './delegation.ts';
export type {
  ApprovalVerdict,
  ChildThreadPlan,
  DelegationContext,
  DelegationErrorCode,
  DelegateInput,
  DelegationTarget,
  NodeKind,
  Placement,
  StopEntry,
  ThreadNode,
} from './delegation.ts';

export {
  EnvironmentLinks,
  OfflineDispatcher,
  OFFLINE_REPLY,
  pickHost,
} from './links.ts';
export type {
  DispatchRequest,
  DispatchResult,
  EnvironmentInfo,
  EnvironmentLink,
  HostPreference,
  OfflineDispatcherOptions,
} from './links.ts';

export { MIGRATION_REQUIREMENT_TEXT, formatBytes, planThreadMigration } from './migration.ts';
export type {
  MigrationBlocker,
  MigrationBlockerCode,
  MigrationItem,
  MigrationItemId,
  MigrationOptions,
  MigrationPlan,
  MigrationRepo,
  MigrationRequirement,
  MigrationSource,
  MigrationTarget,
} from './migration.ts';

export { AdmissionController, describeHolding } from './admission.ts';
export type { Admission, AdmissionOptions, HoldingReason, TurnRequest } from './admission.ts';

export { DEFAULT_RACE_LIMITS, RaceError, assertCanPublish, chooseRaceWinner, compareRace, formatRaceSummary, planRace } from './race.ts';
export type {
  CheckStatus,
  LaneDiff,
  LaneOutcome,
  LaneState,
  LaneVerdict,
  RaceCheckSpec,
  RaceContestant,
  RaceDecision,
  RaceErrorCode,
  RaceInput,
  RaceLimits,
  RaceLane,
  RacePlan,
  RaceReason,
  RaceTieBreak,
  RaceVerdict,
} from './race.ts';

export type { Localized } from './i18n.ts';
