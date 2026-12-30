/**
 * FR-PRV-08 的上下文预算和送达状态工具。
 * orchestrator/switch-provider.ts 负责预览、验证和原子切换。transcript.ts 从当前分支构造
 * 历史摘录。commands.ts 最后把用户本次的完整消息放在摘录之后。
 * 正式服务通过 outbox_effects、SessionRunner 和 message.delivery 记录送达。
 * 下面导出的 MessageDelivery 是独立的状态机示例，不另建第二份服务端送达记录。
 */
export { composePrompt, planHandoff } from './context.ts';
export {
  MessageDelivery,
  decideChatSend,
  decideResend,
  isSafeToResend,
  nextDeliveryState,
} from './delivery.ts';
export type { ChatSendDecision, DeliveryEntry, DeliveryEvent, DeliveryState, ResendDecision } from './delivery.ts';
export type {
  HandoffActivity,
  HandoffBudget,
  HandoffMessage,
  HandoffPlan,
  HandoffRequest,
  HandoffStats,
  HandoffTranscript,
} from './types.ts';
