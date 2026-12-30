/**
 * Ruddan 的类型化契约（v1）。服务端与所有客户端（Web、桌面、手机、命令行）共用这一份（DP-2）。
 * 本包只有类型、常量与纯函数，不依赖任何运行时。
 *
 * 从这里导入：`import type { RpcParams, RpcResult, ThreadSummary } from '@marina/contracts'`。
 * 方法名与事件名以需求文档 §8.6 为准；每个方法所需的作用域见 METHOD_META。
 * 与 v0 相比不兼容的改名（旧名保留为别名的已注明下线条件）：
 * - 线程状态字段 state / stateReason → status / statusReason（ThreadSummary 上两个旧名仍在，值相同）。
 * - 事件 thread.state 的载荷字段 state → status。
 * - 事件 inbox.created → 不再单独发；请求的到达由 permission.request / question 事件本身表达。
 * - 通用方法 command → 拆成按动作命名的方法（thread.send、thread.stop、inbox.resolve 等）。
 * - thread.interrupt → thread.stop；inbox.respond → inbox.resolve；新增 thread.respond（按请求标识答复）。
 * - 原始终端输出 session.output 不再进事件流，改走 output 通知；历史里读不到，用 terminal.snapshot 取当前滚屏。
 * - 设备角色统一为 viewer / responder / controller。
 *
 * v1 定稿之后只增不改的补充（都不影响已有调用）：
 * - 线程事件新增 notice（提供方的一句提示，不是错误）；inbox.resolved 的 by 新增 system 与 provider 两种取值。
 * - 方法表新增 session.open（远程握手的最后一步，见 methods.ts）。
 * - 用户终端：terminal.open / close / list / write / resize / foreground / ports；terminal.snapshot 可以改给 terminalId；
 *   新增 terminal.frame 通知。这些在服务端接进终端宿主之前调用得到 not_implemented。
 */

export * from './git-preferences.ts';
export type * from './delegation.ts';
export type * from './race.ts';
export type * from './im.ts';
export type * from './triggers.ts';
export { imTaskLabel } from './im.ts';
export * from './scopes.ts';
export * from './thread.ts';
export * from './claude-effort.ts';
export * from './codex-effort.ts';
export * from './board.ts';
export * from './provider-instances.ts';
export type * from './provider-switch.ts';
export type * from './inbox.ts';
export type * from './notifications.ts';
export type * from './events.ts';
export * from './command.ts';
export * from './environment.ts';
export type * from './remote.ts';
export type * from './review.ts';
export * from './onboarding.ts';
export type * from './terminal.ts';
export * from './protocol.ts';
export * from './methods.ts';
