/**
 * 命令与回执（DP-6、FR-THR-14）。
 *
 * 命令是意图，不是结果。命令被确认只代表意图已提交；效果由服务端在提交之后执行。
 * 同一个 commandId 重试只会生效一次。远程方法名与这里的命令类型一一对应（见 methods.ts）。
 */
import type { InboxResponse } from './inbox.ts';
import type { PermissionMode, ThreadWait } from './thread.ts';
import type { Scope } from './scopes.ts';
import type { SwitchMessage } from './provider-switch.ts';

interface CommandBase {
  /**
   * 幂等标识，客户端生成。弱网、断线重连、重复点击都带同一个值，就不会重复生效。
   * 对 thread.send 与 thread.steer 来说，它就是 clientMessageId。
   */
  commandId: string;
}

export type ClientCommand =
  | (CommandBase & {
      type: 'thread.create';
      issue?: string;
      title?: string;
      /** 关联的项目根目录；省略则是临时线程（FR-THR-02）。 */
      projectRoot?: string;
      /** 工作目录。没有 projectRoot 时必填。 */
      cwd?: string;
      /** 通过提供方实例启动（FR-PRV-03）。 */
      providerInstanceId?: string;
      /** 直接指定驱动与命令：通用终端、自定义命令。没有提供方实例时用它。 */
      driverId?: string;
      command?: string[];
      env?: Record<string, string>;
      model?: string;
      effort?: string;
      /** 运行模式。省略时按默认值与项目设置解析，默认监督（FR-PRM-02）。 */
      mode?: PermissionMode;
      /** 在项目根运行，还是新建工作树（FR-WS-01）。默认 root。 */
      worktree?: 'root' | 'new';
      /** 项目声明的安装命令会触发 Git hooks 时，是否已经由人确认过（FR-PRM-07）。 */
      allowHooks?: boolean;
    })
  | (CommandBase & SwitchMessage & { type: 'thread.switchProvider' })
  | (CommandBase & ThreadWait & { type: 'thread.wait' })
  | (CommandBase & {
      /** 向线程的会话发送一段输入。没有会话时先启动一个。 */
      type: 'thread.send';
      threadId: string;
      text: string;
      /** 只启动通用终端，不发送按键。此时 text 必须为空，也不写入用户消息。 */
      startOnly?: true;
      workMode?: import('./thread.ts').WorkMode;
      /** 只对这条已经生成且仍在等待确认的计划有效。 */
      approvedPlan?: string;
      files?: { name: string; base64: string }[];
      mentions?: string[];
      model?: string;
      /** 省略沿用本对话的强度，null 恢复提供方默认。 */
      effort?: string | null;
      /** 省略是正常发送；steer 引导当前回合；queue 排到下一回合（FR-THR-12）。 */
      followUp?: 'steer' | 'queue';
    })
  | (CommandBase & {
      /** 引导正在进行的回合。等同于 thread.send 加 followUp: 'steer'。 */
      type: 'thread.steer';
      threadId: string;
      text: string;
    })
  | (CommandBase & {
      /** 按请求标识直接答复一条审批或提问，不必先查待办列表。 */
      type: 'thread.respond';
      threadId: string;
      requestId: string;
      response: InboxResponse;
    })
  | (CommandBase & {
      /** 停止当前回合，等同于按下 Ctrl-C。 */
      type: 'thread.interrupt';
      threadId: string;
    })
  | (CommandBase & {
      type: 'thread.goal';
      threadId: string;
      action: import('./thread.ts').GoalAction;
      expectedVersion: string;
    })
  | (CommandBase & {
      type: 'thread.resize';
      threadId: string;
      cols: number;
      rows: number;
    })
  | (CommandBase & {
      /** 切换运行模式，即时生效（FR-PRM-08）。 */
      type: 'thread.setMode';
      threadId: string;
      mode: PermissionMode;
    })
  | (CommandBase & {
      /** 归档；archived 为 false 时取消归档。 */
      type: 'thread.archive';
      threadId: string;
      archived?: boolean;
      /** 单次选择保留工作树，优先于环境的归档清理策略。 */
      keepWorktree?: boolean;
      /** 归档弹窗显示的工作树与策略版本。 */
      expectedCleanup?: string;
    })
  | (CommandBase & {
      type: 'thread.pin';
      threadId: string;
      pinned: boolean;
    })
  | (CommandBase & {
      /** 原样再排一次最近送出的消息。 */
      type: 'thread.retry';
      threadId: string;
      /** 用户核对安装时看到的最后序号，防止另一设备已重试或发了新消息。 */
      expectedLastSeq?: number;
    })
  | (CommandBase & {
      /** 取消这个线程上还没送出的追问与排队消息。 */
      type: 'thread.followUp.cancel';
      threadId: string;
    })
  | (CommandBase & {
      /** 处理一条请求类待办。答复原样交还给提出请求的智能体。 */
      type: 'inbox.respond';
      itemId: string;
      response: InboxResponse;
    })
  | (CommandBase & {
      type: 'inbox.snooze';
      itemId: string;
      until: number;
    })
  | (CommandBase & {
      type: 'inbox.unsnooze';
      itemId: string;
    })
  | (CommandBase & {
      /** 略过一条状态类待办。审批与提问不能略过，必须答复。 */
      type: 'inbox.dismiss';
      itemId: string;
    })
  | (CommandBase & {
      /** 只补存上一回合的工作树，成功后再让已排队的消息继续（FR-WS-07）。 */
      type: 'checkpoint.retry';
      threadId: string;
      turnId: string;
    })
  | (CommandBase & {
      /** 回滚到检查点（FR-WS-06）。 */
      type: 'checkpoint.revert';
      threadId: string;
      checkpointId: string;
      expectedVersion?: string;
      /** 线程直接跑在项目目录里时，工作树是共用的；必须由人明确确认后才回滚。 */
      allowShared?: boolean;
    });

export type CommandErrorCode =
  | 'invalid_params'
  | 'not_found'
  | 'no_session'
  | 'conflict'
  /** 提供方不支持这件事，例如让终端驱动按选项答复（DP-3）。 */
  | 'unsupported'
  /** 发起者没有足够的权限，例如模式超出提供方支持的范围。 */
  | 'permission_denied'
  /**
   * 需要用户二次确认，例如项目声明的命令会触发 Git hooks、回滚共用的项目目录（FR-PRM-07、FR-WS-06）。
   * data 里带确认凭据与给用户看的说明；带上凭据重发同一条命令才生效。
   */
  | 'confirmation_required';

export interface CommandError {
  code: CommandErrorCode;
  message: string;
  /** 附加信息，例如确认凭据。永不包含令牌与密钥。 */
  data?: unknown;
}

export type CommandReceipt =
  | {
      commandId: string;
      ok: true;
      /** 仅 thread.create 返回。 */
      threadId?: string;
      /** 命令已生效，但有需要让用户知道的事，例如程序不在服务进程的 PATH 里。 */
      warning: string | null;
    }
  | { commandId: string; ok: false; error: CommandError };

/** 写方法成功时的统一返回。被拒绝时不返回它，而是返回一个带错误码的 RPC 错误。 */
export interface Accepted {
  accepted: true;
  commandId: string;
  warning: string | null;
}

/**
 * 一条命令需要哪些作用域。作用域必须根据**校验后**的命令类型来判断，不能信客户端自报的 type。
 * 向会话写入输入属于“操作终端”，需要单独的作用域；答复一条结构化请求不算。
 */
export function scopesForCommand(command: ClientCommand): Scope[] {
  switch (command.type) {
    case 'thread.wait':
      return ['thread:read', 'thread:write'];
    case 'thread.goal':
      return ['thread:read', 'thread:write', 'terminal:operate'];
    case 'thread.switchProvider':
      return ['thread:read', 'thread:write', 'provider:read', 'terminal:operate'];
    case 'thread.create':
    case 'thread.setMode':
    case 'thread.archive':
    case 'thread.pin':
    case 'thread.respond':
    case 'inbox.respond':
    case 'inbox.snooze':
    case 'inbox.unsnooze':
    case 'inbox.dismiss':
      return ['thread:write'];
    case 'checkpoint.revert':
    case 'checkpoint.retry':
    case 'thread.send':
    case 'thread.steer':
    case 'thread.interrupt':
    case 'thread.resize':
      return ['thread:write', 'terminal:operate'];
    default:
      return ['thread:write'];
  }
}
