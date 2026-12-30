/**
 * FR-INB-10。编排器通过 runtime.ts 的 ThreadWaits 接入下列等待和完成规则。
 * 定时或依赖到期只恢复线程并生成待办。审批与提问仍由原请求的答复路径推进。
 * 命令、恢复流程和验收入口见本目录的 README。
 */

export { CompletionGate, describeBlockers } from './completion.ts';
export type { Blocker, BlockerKind, TurnEndVerdict } from './completion.ts';
export { WakeManager } from './waiting.ts';
export type { Escalation, TurnEndReport, Wake, WakeCause, WakeDeps, WakeSource, WaitRecord } from './waiting.ts';
