import type { DelegationLink, LinkedDelegationMethods } from './linked-delegation.ts';
export type * from './linked-delegation.ts';

export type DelegationState = 'pending' | 'starting' | 'running' | 'waiting' | 'stopping'
  | 'stopped' | 'completed' | 'failed' | 'circuitOpen' | 'unknown';

export interface DelegationAttempt {
  id: string;
  n: number;
  state: 'starting' | 'running' | 'waiting' | 'stopping' | 'completed' | 'stopped' | 'failed';
  startedAt: number | null;
  endedAt: number | null;
  unproven: boolean;
}

export interface DelegationTask {
  taskId: string;
  /** 在同一个主对话内按首次派发排序。重试沿用原编号，旧任务可能没有编号。 */
  taskNumber?: number;
  parentTaskId: string | null;
  parentThreadId: string;
  childThreadId: string | null;
  title: string;
  driverId: string;
  model: string | null;
  /** 创建时确定，重试沿用。旧主机没有此字段。 */
  effort?: string | null;
  instanceId: string | null;
  worktree: 'root' | 'new' | 'parent';
  state: DelegationState;
  reason: string | null;
  /** 已结束的回合只待补存，不能用重新启动代替。 */
  waitingForCheckpoint?: boolean;
  /** 尚未派发。核准安装后从主对话继续，沿用原任务和尝试。 */
  waitingForInstall?: boolean;
  /** 仅向可操作的主对话返回。真正继续时仍需重查，不含本机安装命令。 */
  installReady?: true;
  consecutiveStartFailures: number;
  attempts: DelegationAttempt[];
  createdAt: number;
  updatedAt: number;
  /** 子线程末段文字，未经上游确认，不作指令处理。 */
  result: string | null;
}

export interface DelegateTaskInput {
  threadId: string;
  title?: string;
  prompt: string;
  driverId: string;
  model?: string;
  effort?: string;
  /** 只有明确选择配对项目对话时指定，接收方复核本机及项目。 */
  linked?: { environmentId: string; projectId: string };
  providerInstanceId?: string;
  /** 本机默认与父对话同目录。root 始终是项目根，new 新建工作树。跨主机只允许 root 或 new。 */
  worktree?: 'root' | 'new' | 'parent';
  commandId: string;
}

export interface DelegationControl {
  threadId: string;
  taskId: string;
  attemptId: string;
  action: 'stop' | 'retry' | 'reset' | 'confirmRunning' | 'confirmStopped';
  /** 人工核对的退出码。没有退出证据时不能消除未知状态。 */
  exitCode?: number;
  commandId: string;
}

export interface DelegationMessage {
  id: string;
  taskId: string;
  /** 未记录尝试的旧留言保留空值。 */
  attemptId?: string | null;
  fromThreadId: string;
  toThreadId: string;
  text: string;
  createdAt: number;
  delivery: 'pending' | 'delivered' | 'mailbox';
}

export type DelegateBlock = 'trigger' | 'im' | 'depth' | 'capacity' | 'ancestor' | 'archived' | 'workspace';

export interface DelegationListing {
  /** 仅可创建的连接返回。提交时独立复核，不把列表结果当授权。 */
  createBlocked?: DelegateBlock | null;
  /** 只有在普通对话中有控制权限的连接才可操作关联。 */
  links?: DelegationLink[];
  parent: DelegationTask | null;
  tasks: DelegationTask[];
  messages: DelegationMessage[];
}

export interface DelegationMethods extends LinkedDelegationMethods {
  'delegation.list': { params: { threadId: string }; result: DelegationListing };
  'delegation.create': { params: DelegateTaskInput; result: { task: DelegationTask } };
  'delegation.control': { params: DelegationControl; result: { task: DelegationTask } };
  'delegation.message': {
    params: { threadId: string; taskId: string; attemptId?: string; text: string; commandId: string };
    result: { message: DelegationMessage };
  };
}
