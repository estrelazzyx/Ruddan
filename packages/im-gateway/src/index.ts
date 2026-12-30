/**
 * @marina/im-gateway：IM 机器人网关。
 * 由调用方接收原始 HTTP 请求并注入出站客户端。见 README.md 中的接入范围与验证说明。
 */
export { platformConfigFields, validatePlatformConfig } from './platforms/config.ts';
export { receivePlatform, sendPlatform } from './platforms/index.ts';
export { checkPlatform } from './platforms/diagnostics.ts';
export { PlatformDeliveryError } from './platforms/http.ts';
export type {
  CallbackRequest, PlatformConfig, PlatformDelivery, PlatformEvent, PlatformKey, PlatformReceipt, PlatformReply, SendOptions,
} from './platforms/types.ts';

export {
  DEFAULT_TOLERANCE_MS,
  DINGTALK_TOLERANCE_MS,
  decryptFeishu,
  decryptWecom,
  signDingTalk,
  signSlack,
  verifyDiscord,
  verifyDingTalk,
  verifyFeishu,
  verifyInbound,
  verifySlack,
  verifyTelegram,
  verifyWecom,
} from './verify.ts';
export type {
  InboundRequest,
  Platform,
  PlatformSecret,
  VerifyFailure,
  VerifyOptions,
  VerifyResult,
} from './verify.ts';

export {
  GENERIC_NOTICE,
  approvalValue,
  parseInbound,
  renderNotification,
} from './model.ts';
export type {
  InboundKind,
  InboundMessage,
  Localized,
  NoticeInput,
  NoticeKind,
  OutboundMessage,
  RenderOptions,
} from './model.ts';

export {
  DEFAULT_RETENTION_MS,
  ImGateway,
  REPLIES,
  issueHintsOf,
  normalizeCommandText,
  parseApprovalValue,
  parseCommand,
} from './gateway.ts';
export type {
  ApprovalDecision,
  Command,
  GatewayOptions,
  HandleResult,
  ImActor,
  ImStartRequest,
  RelayRecord,
} from './gateway.ts';
