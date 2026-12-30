/** 本机管理。新建和修改都保存为停用，启用必须单独确认当前修订。 */
type MissedRuns = { misfire: 'skip' | 'runOnce' | 'catchUp'; maxCatchUp: number };
export type TriggerWhen =
  | ({ kind: 'interval'; minutes: number } & MissedRuns)
  | ({ kind: 'cron'; expression: string; timeZone: string } & MissedRuns)
  | { kind: 'webhook'; signed: boolean; ratePerMinute: number };

/** 首轮之后的步骤共用同一主机和项目。verify 只读取已批准的项目验证证据。 */
export type TriggerStep =
  | { kind: 'agent'; driverId: string; providerInstanceId?: string; model?: string; effort?: string; prompt: string }
  | { kind: 'approval'; prompt: string }
  | { kind: 'verify' };
export interface TriggerTrace {
  kind: TriggerStep['kind'];
  /** 本次实际选择。编辑或删除原规则后，仍从当时的记录展示。 */
  driverId?: string;
  model?: string;
  effort?: string;
  state: TriggerRunState;
  threadId: string | null;
}
export interface TriggerFlow {
  total: number;
  /** 已送入对话的步骤独立结算，后续步骤不再派发。 */
  remainingCancelled?: true;
  trace: TriggerTrace[];
  /** 仅当前等待项可以答复，确认与该运行、该步骤和最近一次证据绑定。 */
  pending?: { token: string; kind: 'approval' | 'verify'; prompt?: string };
}

export interface TriggerRule {
  name: string;
  environmentId: string;
  projectId: string;
  driverId: string;
  providerInstanceId?: string;
  model?: string;
  effort?: string;
  prompt: string;
  precheckTimeoutMs: number;
  when: TriggerWhen;
  steps?: TriggerStep[];
}

export interface TriggerView extends TriggerRule {
  id: string;
  revision: string;
  enabled: boolean;
  nextAt: number | null;
  hookPath?: string;
  keyReady?: boolean;
  accountLabel?: string;
  /** 与后续步骤顺序一致，仅提供所选账号的显示名。 */
  stepAccounts?: (string | null)[];
}

export type TriggerRunState = 'queued' | 'checking' | 'running' | 'waiting' | 'completed' | 'stopped' |
  'failed' | 'denied' | 'skipped' | 'cancelled' | 'timeout' | 'unconfirmed' | 'busy';
export interface TriggerRun {
  id: string;
  ruleId: string;
  name: string;
  kind: 'scheduled' | 'catchUp' | 'webhook';
  scheduledAt: number;
  threadId: string | null;
  state: TriggerRunState;
  flow?: TriggerFlow;
}
export interface TriggerListing {
  environmentId: string;
  environmentName: string;
  hostUrl: string;
  rules: TriggerView[];
  runs: TriggerRun[];
}

export interface TriggerEdit { id: string; expectedRevision: string }
export interface TriggerMethods {
  'trigger.list': { params: Record<string, never>; result: TriggerListing };
  'trigger.preview': { params: { when: TriggerWhen }; result: { times: number[] } };
  'trigger.save': {
    params: { commandId: string; rule: TriggerRule; edit?: TriggerEdit; secret?: string };
    result: { trigger: TriggerView };
  };
  'trigger.setEnabled': { params: TriggerEdit & { enabled: boolean }; result: { trigger: TriggerView } };
  'trigger.decide': {
    params: { runId: string; token: string; decision: 'proceed' | 'deny' | 'check' };
    result: Record<string, never>;
  };
  'trigger.remove': { params: TriggerEdit; result: Record<string, never> };
}
