/**
 * Claude Code 驱动（原生协议层）。接线方式与哪些地方是「近似」见 README 与协同板第 14 节。
 */

export {
  CLAUDE_CAPABILITIES,
  buildClaudeCommand,
  claudeAdapter,
  createClaudeAdapter,
  startClaudeProcess,
} from './driver.ts';
export type { ClaudeAdapterOptions } from './driver.ts';
export {
  LineSplitter,
  answeredInput,
  assistantEvents,
  backgroundDelta,
  backgroundSnapshot,
  buildAllowResponse,
  buildDenyResponse,
  buildInterruptRequest,
  buildUnsupportedResponse,
  buildUserMessage,
  describeResultError,
  isRateLimitFrame,
  parseFrame,
  permissionAskOf,
  permissionMeta,
  questionOf,
  summarizeToolUse,
  toolResultEvents,
  usageEvent,
} from './protocol.ts';
export type { BackgroundTask, InboundFrame, PermissionAsk, QuestionAsk, Usage } from './protocol.ts';
export { ClaudeSession, OPTION_OUTCOMES, PERMISSION_OPTIONS } from './session.ts';
export type { ClaudeSessionOptions, SessionSink } from './session.ts';
