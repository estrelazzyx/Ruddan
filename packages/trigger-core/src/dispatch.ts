/**
 * 派发时的平台强制规则（FR-PRM-10、11；FR-ORG-08；DP-9）。
 *
 * - 由机器人、定时任务、外部触发起启动的线程，模式固定是监督。触发器的配置里写了更宽的模式也会被收窄回来。
 * - 外部来源标记：来自 IM、issue、网页、Webhook 的请求只作为信息呈现，线程带「来源」标记，默认要求审批。
 * - 触发器必须显式指定运行环境，没有「默认本机」的回落；启动请求里不带任何凭据。
 * - 批准、请求修改、合并必须由人发起，由平台强制，不靠提示词。
 *
 * 运行模式的取值以契约（`@marina/contracts`）为准。
 */
import type { PermissionMode } from '@marina/contracts';
import type { ExternalContent } from './webhook.ts';

/** 固定是监督模式。写成常量是为了在契约给这个取值改名时编译不过。 */
const SUPERVISED = 'supervised' satisfies PermissionMode;

export type TriggerOrigin = 'schedule' | 'webhook' | 'im' | 'issue' | 'web';

/** 请求内容来自外部的那些来源。定时任务是用户自己写的提示词，不算外部。 */
const EXTERNAL_ORIGINS: ReadonlySet<TriggerOrigin> = new Set<TriggerOrigin>(['webhook', 'im', 'issue', 'web']);

export interface ThreadStartRequest {
  prompt: string;
  environmentId: string;
  /** 机器人、定时任务、外部触发起启动的线程固定是监督模式。 */
  mode: typeof SUPERVISED;
  /** 调用方想要的模式更宽时记在这里，方便事后核对。 */
  narrowedFrom: string | null;
  source: { origin: TriggerOrigin; triggerId: string; external: boolean };
  /** 来自外部来源的线程默认要求审批。 */
  requiresApproval: boolean;
  externalContent: ExternalContent | null;
}

export type TriggerErrorCode = 'missing-environment' | 'empty-prompt' | 'needs-human';

export class TriggerError extends Error {
  readonly code: TriggerErrorCode;

  constructor(code: TriggerErrorCode, message: string) {
    super(message);
    this.name = 'TriggerError';
    this.code = code;
  }
}

export interface StartRequestInput {
  prompt: string;
  /** 必须显式给出（FR-ORG-08）。 */
  environmentId?: string;
  origin: TriggerOrigin;
  triggerId: string;
  /** 调用方想要的模式。比监督更宽的一律收窄回监督。 */
  mode?: string;
  externalContent?: ExternalContent | null;
}

export function buildStartRequest(input: StartRequestInput): ThreadStartRequest {
  const prompt = input.prompt.trim();
  if (prompt.length === 0) throw new TriggerError('empty-prompt', '启动请求需要提示词');
  if (!input.environmentId) {
    throw new TriggerError('missing-environment', '启动请求必须指明运行的环境，不能默认在本机跑（FR-ORG-08）');
  }
  const external = EXTERNAL_ORIGINS.has(input.origin);
  return {
    prompt,
    environmentId: input.environmentId,
    mode: SUPERVISED,
    narrowedFrom: input.mode !== undefined && input.mode !== SUPERVISED ? input.mode : null,
    source: { origin: input.origin, triggerId: input.triggerId, external },
    requiresApproval: external,
    externalContent: input.externalContent ?? null,
  };
}

/** 必须由人发起的动作。 */
export const HUMAN_ONLY_ACTIONS: readonly string[] = ['approve', 'requestChanges', 'merge'];

export type TriggerActor = { kind: 'human'; deviceId: string } | { kind: 'automation'; name: string };

/** 批准、请求修改、合并这三类动作，发起者不是人时一律拒绝。其他动作不设这道门。 */
export function assertHumanInitiated(action: string, actor: TriggerActor | undefined): void {
  if (!HUMAN_ONLY_ACTIONS.includes(action)) return;
  if (actor?.kind !== 'human') {
    throw new TriggerError('needs-human', `「${action}」必须由人发起（DP-9），不能由自动流程或智能体代劳`);
  }
}
