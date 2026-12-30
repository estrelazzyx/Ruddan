/**
 * 适配器层：把提供方的原生协议翻译成 Ruddan 的操作与事件。
 * 上层只认这里的接口和能力声明，不认任何一家厂商（DP-3）。
 */
import type { PermissionMode, ProviderCapabilities, UsageWindow } from '@marina/contracts';

export interface StartSessionInput {
  threadId: string;
  /** 当前实例的程序版本与帮助中已确认的可选参数。未探测时不添加任何可选能力。 */
  supportedFlags?: readonly string[];
  /** 要运行的程序与参数，首元素必须是绝对路径。 */
  command: string[];
  cwd: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  /** 启动时用的运行模式。省略时由驱动按最严的一档（监督）启动（FR-PRM-02）。 */
  mode?: PermissionMode;
  model?: string | null;
  /** 提供方自己的会话标识。续接之前的对话时原样带回；新会话为 null 或省略。 */
  resumeSessionId?: string | null;
  /** 从检查点生成的会话在第一次续接时必须核对最后一轮，不能退回空会话。 */
  requiredTurnId?: string;
  /** 选择原生续接时，不能在续接失败后把同一条消息交给空会话。 */
  requireResume?: boolean;
}

/** 审批请求的类别。驱动给不出就不填；没填的请求一律问人。 */
export type PermissionRequestKind = 'command' | 'fileEdit' | 'other';

/**
 * 提供方发来的事实。每个事件都来自协议的真实信号，没有一个是计时器推测出来的（FR-PRV-04）。
 * 带“可选”标记的字段是为了兼容已有的驱动才不设为必填：**省略一律视为“提供方没给”**，
 * 上层不得凭空补上，也不得因为缺了它就放宽裁决。
 */
export type ProviderEvent =
  | { type: 'started'; pid: number | null }
  /** 提供方公布了自己的会话标识。恢复会话时原样带回。 */
  | { type: 'session.ready'; sessionId: string | null }
  /** 原始终端输出。只有声明 `output: 'terminal'` 的驱动会发。 */
  | { type: 'output'; data: Uint8Array }
  /** 助手文本增量。只有声明 `output: 'structured'` 的驱动会发。 */
  | { type: 'text.delta'; text: string; plan?: true }
  | { type: 'tool.call'; callId: string; name: string; summary: string; input?: string | null }
  /** 协议没有报告结果，停止等待。没有独立信号的驱动由编排器在回合或进程结束时补记。 */
  | { type: 'tool.closed'; callId: string; reason: 'completed' | 'interrupted' | 'error' }
  | {
      type: 'tool.result';
      callId: string;
      ok: boolean;
      summary: string;
      /** 只放预览。原始输出走独立通道，不进事件流（§7.5）。 */
      outputPreview?: string | null;
      durationMs?: number | null;
    }
  | {
      type: 'permission.request';
      requestId: string;
      summary: string;
      options: { id: string; label: string }[];
      /** 类别。可选。 */
      kind?: PermissionRequestKind;
      /** 协议提供的工具名称。ExitPlanMode 等需要人工决定，不能根据摘要猜测。 */
      toolName?: string;
      /** 发起请求的子智能体的名字（FR-PRM-04）。可选。 */
      agentName?: string | null;
      /** 要执行的确切命令与要写入的文件（FR-INB-03）。可选。 */
      detail?: { command: string[] | null; paths: string[] | null } | null;
      /** 每个选项是放行还是拒绝。可选；没填的请求不会被自动放行。 */
      optionOutcomes?: Readonly<Record<string, 'allow' | 'deny'>> | null;
    }
  | {
      type: 'question';
      requestId: string;
      text: string;
      options: { id: string; label: string }[] | null;
      /** 提供方给出的推荐项（FR-INB-11）。可选；没填就不显示推荐。 */
      recommendedOptionId?: string | null;
    }
  | { type: 'usage.limits'; primary: UsageWindow | null; secondary: UsageWindow | null }
  | { type: 'usage'; model?: string | null; cachedTokens?: number; cacheWriteTokens?: number; cacheWrite1hTokens?: number; inputTokens: number; outputTokens: number; contextUsedPct?: number | null }
  /** 额度或限流错误。提供方给出重置时间时带上（FR-PRV-07）。 */
  | { type: 'rateLimited'; resetAt: number | null }
  /** 后台任务或子智能体开始、结束。回合结束后仍有后台任务在上报时，靠它判断能否回收（6.3.3）。 */
  | { type: 'background.started'; taskId: string; name: string; scope?: 'turn' | 'session'; nativeAgent?: true }
  | { type: 'background.ended'; taskId: string; outcome?: 'interrupted' | 'failed' | 'unconfirmed' }
  /**
   * 提供方自己了结了一条还没人答复的请求，例如这一轮被中断时它把挂着的审批撤了。
   * 内核据此撤回已经建出的待办；不报的话，人再去点会得到一句“这条请求已经不在了”。
   */
  | { type: 'request.cancelled'; requestId: string }
  /** 提供方的一句提示，不是错误，例如“没能续接上，改为新会话”。 */
  | { type: 'notice'; message: string }
  /** 提供方报了一个错误，但这一轮还没有结束。 */
  | { type: 'error'; message: string }
  /** providerTurnId 只在协议确认该回合边界时提供。仅供主机绑定检查点，不传入客户端事件。 */
  | { type: 'turn.ended'; reason: 'completed' | 'interrupted' | 'error'; message?: string; providerTurnId?: string }
  /** 异步启动失败与正常退出需分开显示。进程已生成、协议尚未就绪时，退出码本身不足以判断。 */
  | { type: 'exited'; exitCode: number; signal: number | null; startupFailed?: boolean };

/** 有协议回执的提供方在接收消息后结算。不能确认时禁止主动重放。 */
export type DeliveryReceipt =
  | { state: 'sent'; detail: null }
  | { state: 'failed' | 'unconfirmed'; detail: string };

/** 一个活着的提供方进程，挂在线程上。 */
export interface ProviderSession {
  readonly alive: boolean;
  /** 只有明确选择计划的回合才传 true。一个进程可连续处理计划和普通回合。 */
  write(text: string, images?: { mediaType: string; data: string }[], model?: string, effort?: string, plan?: boolean): void;
  /** 只选择一种发送接口。支持回执时，入队本身不算送达。 */
  writeWithReceipt?(text: string, images?: { mediaType: string; data: string }[], model?: string, effort?: string, plan?: boolean): Promise<DeliveryReceipt>;
  /** 原始终端键盘输入，不归一化换行、不补回车；仅终端驱动可提供。 */
  writeRaw?(data: string): void;
  /** 答复一条结构化请求（审批或提问）。不支持结构化请求的驱动会抛错。 */
  respond(requestId: string, response: { optionId: string } | { text: string }): void;
  /** 中断当前回合。 */
  interrupt(): void;
  resize(cols: number, rows: number): void;
  /** 结束进程。每条终止路径都要收尾未决的工具调用与请求（FR-PRV-06）。 */
  kill(): void;
  /**
   * 切换运行模式，即时生效（FR-PRM-08）。驱动做不到即时切换时不实现它，
   * 由上层决定是否重启会话；不得假装切过去了。
   */
  setMode?(mode: PermissionMode): void;
}

export interface ForkForRollbackInput extends StartSessionInput {
  resumeSessionId: string;
  providerTurnId: string;
  signal: AbortSignal;
}

export interface ProviderAdapter {
  readonly id: string;
  readonly capabilities: Readonly<ProviderCapabilities>;
  /** 落库前检查驱动自己的启动参数。返回可安全展示的拒绝说明，不回显原输入。 */
  validateLaunch?(command: readonly string[], env?: Readonly<Record<string, string>>): string | null;
  /** 只建立经过边界核对的新会话。不发送用户输入，不修改源对话或项目文件。 */
  forkForRollback?(input: ForkForRollbackInput): Promise<{ sessionId: string; providerTurnId: string }>;
  startSession(input: StartSessionInput, emit: (event: ProviderEvent) => void): ProviderSession;
}
