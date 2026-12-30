import type { DelegationTask } from './delegation.ts';

// 源主机只保存关联标识和人的核对结果。没有目标环境账号、路径、任务正文或远程执行权限。
export type LinkPending = 'unverified' | 'stopRequested';
export type LinkConclusion =
  | { state: 'withdrawn' }
  | { state: 'completed' | 'failed' | 'stopped'; taskId: string; attemptId: string };
export type DelegationLink = {
  id: string;
  threadId: string;
  environmentId: string;
  targetThreadId: string;
  createdAt: number;
  updatedAt: number;
} & ({ state: LinkPending } | LinkConclusion);

export type LinkRequest = Pick<DelegationLink, 'id' | 'threadId'> & (
  | { action: 'reserve'; environmentId: string; targetThreadId: string }
  | { action: 'stop' }
  | { action: 'confirm'; expected: LinkPending; conclusion: LinkConclusion }
);

export type LinkLookup = { state: 'missing' | 'withdrawn' } | { state: 'found'; task: DelegationTask };
export interface LinkedDelegationMethods {
  'delegation.link': { params: LinkRequest; result: { link: DelegationLink; fresh: boolean } };
  'delegation.lookupLink': {
    params: { threadId: string; environmentId: string; id: string; action: 'check' | 'withdraw' };
    result: LinkLookup;
  };
}
