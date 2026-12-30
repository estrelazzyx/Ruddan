/** FR-ORG-07/08/13。管理操作仅在本机连接提供。回包不包含任何凭据。 */
export type ImPlatform = 'feishu' | 'telegram' | 'dingtalk' | 'wecom' | 'slack' | 'discord';

export interface ImRule {
  name: string;
  platform: ImPlatform;
  environmentId: string;
  projectId: string;
  driverId: string;
  providerInstanceId?: string;
  model?: string;
  effort?: string;
  chatIds: string[];
  senderIds: string[];
  approverIds: string[];
  /** 钉钉与企业微信在资料完备时默认使用按钮。关闭后保留文字审批。 */
  approvalCards?: boolean;
  privacy: boolean;
  locale: 'zh' | 'en';
  enabled: boolean;
}

export interface ImBinding extends ImRule {
  id: string;
  revision: string;
  callbackPath: string;
  credentialsReady: boolean;
  /** 本机接入向导仅提示是否需要补填整组可选项，不下发凭据。 */
  receiverOptional?: boolean;
  /** 已保存的来源可以先核对另一台收件机，再由本机用户确认更换。 */
  canMoveReceiver?: boolean;
  /** 表示此绑定已具备卡片字段，平台授权与模板部署仍需在租户中确认。 */
  cardReady?: boolean;
  relay?: { url: string; state: 'connecting' | 'online' | 'offline' | 'paused'; lastConnectedAt: number | null };
  /** 仅统计当前 revision。历史接入仍可在 recent 核对，不能证明新配置已生效。 */
  lastReceivedAt: number | null;
  lastDeliveredAt: number | null;
  activeJobs: number;
}

export type ImActivityState = 'queued' | 'working' | 'started' | 'replied' | 'denied' | 'stale' | 'failed'
  | 'uncertain' | 'sent' | 'cancelled';

export interface ImActivity {
  id: string;
  bindingId: string;
  direction: 'in' | 'out';
  /** 机器人原始任务号。只用于显示与关联，绝不作为审批凭据。 */
  taskRef?: string | null;
  action: 'run' | 'status' | 'approval' | 'question' | 'help' | 'reply' | 'failed' | 'ready' | 'rateLimited';
  at: number;
  state: ImActivityState;
  threadId: string | null;
  canRetry: boolean;
}

const taskLabels = {
  ready: ['本轮已结束', 'Turn finished'], failed: ['未完成', 'Failed'], stopped: ['已停止', 'Stopped'],
  unknown: ['状态待核实', 'Status unconfirmed'], approval: ['等待审批', 'Awaiting approval'],
  question: ['等待回答', 'Awaiting an answer'], waiting: ['等待处理', 'Waiting'],
  starting: ['启动中', 'Starting'], running: ['进行中', 'In progress'],
  checkpoint: ['等待补存检查点', 'Checkpoint needs attention'],
} as const;
export type ImTaskState = keyof typeof taskLabels;
export function imTaskLabel(state: ImTaskState, locale:'zh'|'en') {
  return taskLabels[state]?.[locale==='en'?1:0] ?? taskLabels.unknown[locale==='en'?1:0];
}

export interface ImTaskSummary {
  threadId: string;
  bindingId: string;
  taskRef: string | null;
  state: ImTaskState;
  startedAt: number;
}

export interface ImListing {
  /** 仅列出已从自托管收件机同步、等待本机确认的任务。正文需逐条查看。 */
  offline?: { id: string; bindingId: string; receivedAt: number; expiresAt: number }[];
  /** 本机最近任务，不含会话正文、指令、聊天身份或审批凭据。 */
  tasks?: ImTaskSummary[];
  /** 当前主机通知规则对机器人投递的实际限制，独立于每个绑定的隐私选项。 */
  notificationPolicy?: 'off'|'private'|'noApproval'|'available';
  environmentId: string;
  name: string;
  hostUrl: string;
  platforms: { id: ImPlatform; required: string[]; optional: string[] }[];
  bindings: ImBinding[];
  recent: ImActivity[];
}
export interface ImRevision { id: string; expectedRevision: string }
type ReceiverAddress = { url: string; token: string };
export type ReceiverCheck = 'ready' | 'saved' | 'busy' | 'identity' | 'credentials' | 'clock' | 'route' |
  'callback' | 'callbackGet' | 'unreachable' | 'timeout' | 'sourceUnavailable' | 'syncing' | 'useNewCode';
/** 跨进程只传下列固定诊断码与时刻。平台报文、账号、地址及原始报错不进入报告。 */
export type ImProbeFailure = 'rejected'|'forbidden'|'ip'|'throttled'|'timeout'|'unavailable'|'invalid'|'network';
export interface ImPlatformCheck {
  auth:'ok'|ImProbeFailure;
  registration:'unknown'|'manual'|'match'|'path'|'missing'|'different';
  registrationError?:ImProbeFailure;
  warnings:('username'|'identity'|'publicKey'|'messages'|'buttons'|'pending'|'notBot')[];
  lastErrorAt?:number;
}

export type ImSignalCode = 'bad-signature'|'stale-timestamp'|'malformed'|'decrypt-failed'|'unconfigured'
  |'challenge'|'ignored'|'noActor'|'chat'|'sender'|'approver'|'command'|'cardsOff'|'duplicate'
  |'rateLimited'|'accepted'|'held'|'offline'|'forwarded'|'invalidRun'|'compressed'|'tooLarge'|'proxy'|'wrongRoute';
export interface ImSignal { code:ImSignalCode; at:number }
export interface ImDiagnostics {
  checkedAt:number;
  enabled:boolean;
  credentialsReady:boolean;
  receiver?:'online'|'connecting'|'offline'|'paused';
  receiverSignals?:boolean;
  /** 最新一次投递的入口结果，与本次帮助指令的实际处理情况分开。 */
  incoming?:ImSignal;
  lastHelp?:{at:number; input:ImActivityState; reply?:ImActivityState};
  latestDelivery?:{at:number; state:ImActivityState};
  platform?:ImPlatformCheck;
}
export interface ImMethods {
  'im.diagnose': { params:ImRevision & ({mode:'local'} | {mode:'platform';origin?:string}); result:ImDiagnostics };
  'im.list': { params: Record<string, never>; result: ImListing };
  'im.save': {
    params: { binding: ImRule; credentials?: Record<string,string>; edit?: ImRevision; commandId: string;
      /** 省略沿用，null 关闭。令牌不进入列表和收发记录。 */
      relay?: { url: string; token: string } | null };
    result: { binding: ImBinding };
  };
  'im.remove': { params: ImRevision; result: Record<string, never> };
  /** 本机所有者的两步接入。检查不接管回调，确认时再核对一次。 */
  'im.setupReceiver': { params: ImRevision & (
    { action: 'check'; relay?: ReceiverAddress } |
    { action: 'checkMove'; relay: ReceiverAddress } |
    { action: 'connect'; relay: ReceiverAddress; commandId: string } |
    { action: 'move'; relay: ReceiverAddress; commandId: string; sourceDisabled?: boolean }
  ); result: { status: ReceiverCheck } };
  'im.retry': { params: ImRevision & { deliveryId: string }; result: Record<string, never> };
  'im.inspectOffline': { params: ImRevision & { inputId: string };
    result: { prompt: string; actor: string; chatId: string; topicId?: string } };
  'im.resolveOffline': { params: ImRevision & { inputId: string; decision: 'start' | 'discard' };
    result: Record<string, never> };
}
