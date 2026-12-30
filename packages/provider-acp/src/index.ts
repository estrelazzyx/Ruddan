/**
 * ACP 通用驱动。接线方式与哪些地方是「近似」见 README 与协同板。
 */

export {
  ACP_CAPABILITIES,
  ACP_CLIENT,
  acpAdapter,
  createAcpAdapter,
  startAcpProcess,
} from './driver.ts';
export type { AcpAdapterOptions } from './driver.ts';
export {
  LineSplitter,
  ProviderRpcError,
  buildAck,
  buildCancel,
  buildClose,
  buildElicitationResponse,
  buildInitialize,
  buildMethodNotFound,
  buildPermissionResponse,
  buildPrompt,
  buildSessionLoad,
  buildSessionNew,
  buildSessionResume,
  describeRpcError,
  describeToolCall,
  elicitationContent,
  handshakeOf,
  isElicitation,
  isResponse,
  looksRateLimited,
  parseLine,
  permissionAskOf,
  permissionEventOf,
  questionOf,
  stopReasonOf,
  updateOf,
  usageOf,
} from './protocol.ts';
export type {
  ChoiceOption,
  ClientInfo,
  Handshake,
  JsonRpcId,
  PermissionAsk,
  PermissionKind,
  PermissionRequestEvent,
  QuestionAsk,
  RpcError,
  RpcMessage,
  RpcRequest,
  RpcResponse,
  TurnReason,
  TurnSignal,
  Usage,
} from './protocol.ts';
export { AcpSession } from './session.ts';
export type { AcpSessionOptions, SessionSink } from './session.ts';
