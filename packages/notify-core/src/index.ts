/**
 * @marina/notify-core 的公开入口。
 * 通知核心（WP-10）：五类触发、按类型开关、隐私模式、同类合并、免打扰、可补拉的持久队列。
 * 只做决定，不碰传输；怎么送到设备上由 Sink 实现（系统通知、Web Push）。
 */
export {
  NOTIFICATION_KINDS,
  type NotificationContent,
  type NotificationKind,
  type NotificationLabels,
  type NotificationQueue,
  type NotificationRecord,
  type NotificationSettings,
  type NotificationSettingsPatch,
  type NotificationState,
  type QuietHours,
  type Signal,
  type Sink,
  type TimerClearer,
  type TimerSetter,
} from './types.ts';
export {
  CATCH_UP_MAX_AGE_MS,
  DEFAULT_LABELS,
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_URGENT_KINDS,
  MERGE_WINDOW_MS,
} from './defaults.ts';
export {
  signalFromInboxEntry,
  signalFromThreadEvent,
  resolutionFromThreadEvent,
  type ThreadEventContext,
} from './signals.ts';
export { isQuietHours, parseClock, quietHoursEnd, resolveQuietHours, type ResolvedQuietHours } from './quiet-hours.ts';
export { clip, genericContent, renderContent, MAX_TITLE_LENGTH, type RenderInput } from './content.ts';
export { createMemoryQueue } from './queue-memory.ts';
export {
  createNotificationEngine,
  resolveSettings,
  type EngineOptions,
  type IngestResult,
  type NotificationEngine,
  type ResolveInput,
} from './engine.ts';
// 给接进服务端的测试用：假时钟与记录式的 Sink。
export { createFakeClock, createRecordingSink, type FakeClock, type RecordingSink } from './testing.ts';
