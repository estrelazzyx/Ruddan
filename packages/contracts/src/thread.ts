/**
 * 提供方能力、运行模式、线程（FR-PRV-01、FR-PRM-01、FR-THR）。
 */

/** 运行模式。界面只展示提供方真正支持的那几档（FR-PRM-01、DP-3）。 */
export const PERMISSION_MODES = ['supervised', 'autoAcceptEdits', 'auto', 'fullAccess'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** 对话工作方式与运行权限独立。计划仅由声明原生能力的驱动运行。 */
export type WorkMode = 'chat' | 'goal' | 'plan';
export type GoalAction = 'pause' | 'resume' | 'finish' | 'clear';
export interface ThreadWork {
  goal?: { text: string; version: string; state: 'active' | 'paused' | 'completed' };
  plan?: { id: string; state: 'writing' | 'ready' | 'clarify'; body?: string };
}

/** 新线程的默认模式（FR-PRM-02）。 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'supervised';

/**
 * 适配器的静态能力声明。编排与界面只读这份声明，不读厂商名（DP-3、FR-PRV-01）。
 * 声明为不支持的能力一律不展示，禁止用自动应答或计时器伪装。
 * 带“可选”标记的几项是为了兼容已有的驱动才不设为必填：**省略一律视为不支持**。
 */
export interface ProviderCapabilities {
  /** 真正支持的运行模式。为空表示该驱动不提供结构化的权限控制。 */
  permissionModes: readonly PermissionMode[];
  /** 能否可靠判断一个回合何时结束。为 false 时界面不得显示回合进度。 */
  detectsTurnEnds: boolean;
  /** 能否结构化地呈现审批与提问，从而进入待办收件箱。 */
  structuredRequests: boolean;
  reportsUsage: boolean;
  supportsFork: boolean;
  supportsRollback: boolean;
  supportsImageInput: boolean;
  supportsResume: boolean;
  /** 新建会话时可指定模型标识，留空使用提供方默认值。 */
  supportsModelSelection?: boolean;
  supportsTurnModel?: boolean;
  /** 驱动支持在发送下一条消息时改变推理强度。 */
  supportsTurnEffort?: boolean;
  /** 输出形态：结构化的文本增量，或原始终端字节流。 */
  output: 'terminal' | 'structured';
  /** 回合进行中能否插话，即“引导当前回合”（FR-THR-12）。可选。 */
  supportsSteer?: boolean;
  /** 能否把消息排到下一回合（FR-THR-12）。可选。 */
  supportsQueue?: boolean;
  /** 是否原生支持计划模式（FR-THR-11）。可选。 */
  supportsPlan?: boolean;
  /** 驱动能否在完全访问的进程里临时收紧权限并等待人工确认。省略时禁用该组合。 */
  planInFullAccess?: boolean;
  /** 提供方能区分方案正文与普通说明时，仅原生方案可以获准执行。 */
  reportsPlanBody?: boolean;
  /** 能否汇报子智能体的起止（FR-PRM-04）。可选。 */
  supportsSubagents?: boolean;
}

/** 选择器、切换预览和派发前的最终裁决共用同一条能力判断。 */
export function canPlanInMode(caps: Pick<ProviderCapabilities,'supportsPlan'|'planInFullAccess'> | undefined,
  mode: PermissionMode | undefined | null): boolean {
  return !!caps?.supportsPlan && !!mode && (mode !== 'fullAccess' || caps.planInFullAccess === true);
}

/**
 * 线程状态由服务端判定并持久化，客户端不得用本地时钟自行推导（FR-THR-03）。
 * idle 空闲；running 进行中；waiting 等待中（带原因）；ready 就绪；
 * readyUnverified 就绪但验证失败；failed 失败。
 */
export const THREAD_STATUSES = ['idle', 'running', 'waiting', 'ready', 'readyUnverified', 'failed'] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

/** 旧名，保留给已经交付的模块。下线条件：收件箱模块（apps/server/src/inbox/）改用 ThreadStatus 之后。 */
export const THREAD_STATES = THREAD_STATUSES;
/** 旧名，见 THREAD_STATES。 */
export type ThreadState = ThreadStatus;

/** 线程引用提供方的方式。通过提供方实例建立的线程带实例；直接指定驱动与命令的线程实例为空。 */
export interface ProviderRef {
  /** 提供方实例的标识（FR-PRV-03）；没有实例时为 null。 */
  instanceId: string | null;
  /** 给人看的名字，例如驱动名或用户给实例起的名字。 */
  label: string;
  model: string | null;
  capabilities: ProviderCapabilities;
}

/** 用户在本环境里打开过的项目（FR-THR-01）。 */
export interface ProjectInfo {
  id: string;
  title: string;
  /** 项目根目录的绝对路径。 */
  root: string;
  createdAt: number;
  updatedAt: number;
}

/** 等待中的线程在等什么（FR-INB-10）。没有绑定唤醒源的等待，超时后升级为待办。 */
export interface WaitingFor {
  reason: string;
  wakeSource: string | null;
  /** 主机时钟的毫秒时间戳。由主机宣布到期。 */
  dueAt?: number;
  /** 仅非访客的 thread.get 返回，不写入共享线程历史。 */
  targetThreadId?: string;
}

/** 主动等待不会运行命令。null 表示撤销当前等待。 */
export interface ThreadWait {
  threadId: string;
  expectedLastSeq: number;
  source: { kind: 'timer'; dueAt: number } | { kind: 'thread'; threadId: string } | null;
}

export interface ThreadSummary {
  /** 侧边对话保留独立的消息与执行历史，只有父对话的标识属于关联信息。 */
  sideOf?: string;
  /** 仅可查看整台环境的设备可获知，单对话分享不包含上级或其他对话的标识。 */
  delegatedFrom?: string;
  /** 当前委派在直属主对话内的序号，只向可读取委派关系的会话提供。 */
  taskNumber?: number;
  delegationState?: import('./delegation.ts').DelegationState;
  parentTitle?: string;
  childCount?: number;
  id: string;
  /** 关联的项目；临时线程为 null（FR-THR-02）。 */
  projectId: string | null;
  projectTitle: string | null;
  environmentId: string;
  environmentName: string;
  title: string;
  provider: ProviderRef;
  /** 驱动标识。这是内核的事实来源，provider 字段是由它和提供方实例拼出来的。 */
  driverId: string;
  model: string | null;
  effort?: string;
  mode: PermissionMode;
  /** 实际启动的命令，首元素已解析为绝对路径。 */
  command: string[];
  /** 线程的工作目录：项目根，或它自己的工作树。 */
  cwd: string;
  workspace: 'root' | 'worktree';
  /** 主对话和委派共用一棵工作树，恢复检查点前必须明确确认。 */
  sharedWorktree?: true;
  branch: string | null;
  status: ThreadStatus;
  /** 进入当前状态的原因，例如 `session-started`、`recovered`、`turn:completed`、`exited:0`。 */
  statusReason: string | null;
  /** status 的旧名，值总是与 status 相同。下线条件见 ThreadStatus。 */
  state: ThreadStatus;
  /** statusReason 的旧名，值总是与 statusReason 相同。 */
  stateReason: string | null;
  waitingFor: WaitingFor | null;
  openInboxCount: number;
  /** 仍在等待送出的追问条数，不含已交给提供方的消息。 */
  pendingFollowUps?: number;
  isPinned: boolean;
  isArchived: boolean;
  /** 本服务进程里是否有一个活着的提供方会话。 */
  sessionAlive: boolean;
  createdAt: number;
  updatedAt: number;
  /** 该线程事件流的最后一个序号。客户端用它做断线续传的游标（FR-RMT-20）。 */
  lastSeq: number;
}
