import type { DelegationState } from './delegation.ts';
import type { FileDiff } from './review.ts';

export interface RaceCandidate {
  driverId: string;
  model?: string;
  effort?: string;
  providerInstanceId?: string;
}

export interface RacePublication {
  taskId: string;
  branch: string;
  head: string;
  at: number;
  remote?: string;
  remoteState?: 'sent' | 'uncertain';
}

export interface RaceLaneSummary extends RaceCandidate {
  taskId: string;
  childThreadId: string | null;
  state: DelegationState;
  reason: string | null;
  attemptId: string | null;
  waitingForCheckpoint?: boolean;
}

export type RaceBlock = 'project' | 'managed' | 'archived' | 'capacity' | 'workspace' | 'active';

export interface RaceSummary {
  raceId: string;
  threadId: string;
  title: string;
  prompt: string;
  createdAt: number;
  baseRef: string;
  base: string;
  state: 'running' | 'finished' | 'published';
  lanes: RaceLaneSummary[];
  published?: RacePublication;
}

export type RaceLaneBlock = 'running' | 'failed' | 'unavailable' | 'base' | 'changed' | 'empty' | 'large' | 'binary' | 'checkpoint' | 'published';

export interface RaceComparison extends RaceLaneSummary {
  branch: string | null;
  head: string | null;
  includesUncommitted: boolean;
  diff: FileDiff[];
  additions: number;
  deletions: number;
  bytes: number;
  eligible: boolean;
  blocked: RaceLaneBlock | null;
  /** 绑定竞速、尝试、检查点与当前工作树的比较结果。候选不可用时为 null。 */
  version: string | null;
}

export interface RacePublishPlan {
  ticket: string;
  branch: string;
  head: string;
  sourceHead: string;
  includesUncommitted: boolean;
  hooks: string[];
  remote?: string;
  destination?: string;
  expiresAt: number;
}

type RaceRef = { threadId: string; raceId: string };
export interface RaceMethods {
  'race.list': {
    params: { threadId: string };
    result: { races: RaceSummary[]; blocked?: RaceBlock | null };
  };
  'race.create': {
    params: { threadId: string; commandId: string; title?: string; prompt: string; candidates: RaceCandidate[] };
    result: { race: RaceSummary };
  };
  'race.compare': {
    params: RaceRef;
    result: { race: RaceSummary; lanes: RaceComparison[]; remotes: string[] };
  };
  'race.publishPlan': {
    params: RaceRef & { taskId: string; expectedVersion: string; remote?: string };
    result: RacePublishPlan;
  };
  'race.publish': { params: RaceRef & { ticket: string }; result: { race: RaceSummary } };
  'race.cancelPublish': { params: RaceRef & { ticket: string }; result: Record<string, never> };
}
