/**
 * Codex 驱动（原生协议层）。接线方式与哪些地方是「近似」见 README 与协同板。
 */

export {
  CODEX_CAPABILITIES,
  CODEX_CLIENT,
  buildCodexCommand,
  codexAdapter,
  createCodexAdapter,
  policyFor,
  startCodexProcess,
} from './driver.ts';
export type { CodexAdapterOptions } from './driver.ts';
export {
  APPROVAL_OPTIONS,
  APPROVAL_OUTCOMES,
  METHOD_NOT_FOUND,
  LineSplitter,
  ProviderRpcError,
  approvalDecisionOf,
  approvalResult,
  buildApprovalResult,
  buildElicitationResult,
  buildInitialize,
  buildInitialized,
  buildRpcError,
  buildThreadResume,
  buildThreadStart,
  buildTurnInterrupt,
  buildTurnStart,
  buildUserInputResult,
  createNoticeContext,
  describeRpcError,
  elicitationContent,
  errorOf,
  isLimitError,
  isResponse,
  itemEvents,
  notificationOf,
  parseLine,
  serverRequestOf,
  threadIdOf,
  turnIdOf,
} from './protocol.ts';
export type {
  ApprovalDecision,
  ApprovalRequest,
  ApprovalStyle,
  ClientInfo,
  ElicitationRequest,
  IncomingRequest,
  JsonRpcId,
  NoticeContext,
  Policy,
  RateWindow,
  RpcError,
  RpcMessage,
  RpcRequest,
  RpcResponse,
  Signal,
  SimpleQuestion,
  UnsupportedRequest,
  UserInputQuestion,
  UserInputRequest,
} from './protocol.ts';
export { CodexSession } from './session.ts';
export type { CodexSessionOptions, SessionSink } from './session.ts';
