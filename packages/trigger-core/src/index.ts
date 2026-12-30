/**
 * @marina/trigger-core：定时任务、Webhook 与 PR 监视的触发源。
 * 纯逻辑：时钟、定时器、存储、托管平台查询、启动线程的接口都由调用方注入。见 README.md。
 */

export { CronParseError, FIELD_NAMES, nextRun, previousRun, parseCron } from './cron.ts';
export type { CronSpec } from './cron.ts';

export {
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_CATCH_UP,
  Scheduler,
  computeDue,
  createMemoryStateStore,
  fireTimesBetween,
  validateSchedule,
} from './schedule.ts';
export type {
  CancelReason,
  DueRun,
  DueSet,
  MisfirePolicy,
  Schedule,
  ScheduleStateStore,
  SchedulerOptions,
  TickResult,
} from './schedule.ts';

export {
  createMemoryRateMeter,
  createMemorySeen,
  createWebhookGuard,
  evaluateWebhook,
  externalContentOf,
  signWebhook,
} from './webhook.ts';
export type {
  ExternalContent,
  RateMeter,
  SeenEvents,
  WebhookDeps,
  WebhookRejection,
  WebhookRequest,
  WebhookTrigger,
  WebhookVerdict,
} from './webhook.ts';

export { PrWatchError, PrWatcher, diffSnapshots } from './pr-watch.ts';
export type {
  CheckStatus,
  PrEvent,
  PrEventKind,
  PrSnapshot,
  WatchActor,
  WatchErrorCode,
  WatchIncomplete,
  WatchPolicy,
  WatchState,
  WakeUp,
} from './pr-watch.ts';

export { commentKeyOf, snapshotFromPullRequest } from './pr-source.ts';
export type { SnapshotOptions } from './pr-source.ts';

export { DEFAULT_MAX_READ_FAILURES, DEFAULT_POLL_MS, PrWatchLoop } from './pr-watch-loop.ts';
export type { PrWatchEntry, PrWatchLoopOptions, PrWatchStall, PrWatchTick } from './pr-watch-loop.ts';

export { HUMAN_ONLY_ACTIONS, TriggerError, assertHumanInitiated, buildStartRequest } from './dispatch.ts';
export type { StartRequestInput, ThreadStartRequest, TriggerActor, TriggerErrorCode, TriggerOrigin } from './dispatch.ts';
