import type { DelegationState } from './delegation.ts';

/** FR-ORG-04。排列只改变工作安排，不发消息、不改审批、验证或 PR。 */
export const BOARD_LANES = ['todo', 'doing', 'review', 'ready', 'merged'] as const;
export type BoardLane = typeof BOARD_LANES[number];
export type BoardReason = 'idle' | 'active' | 'blocked' | 'attention' | 'failed' | 'plan' | 'done'
  | 'checking' | 'unverified' | 'verified' | 'openPr' | 'merged' | 'delegating' | 'uncertain';
export interface BoardCard {
  threadId: string;
  lane: BoardLane;
  automatic: BoardLane;
  reason: BoardReason;
  delegation?: { parentThreadId: string; taskId: string; state: DelegationState; previous?: boolean };
  activeChildren?: number;
  bot?: boolean;
}

export interface ThreadBoardView {
  /** 用于并发移动校验，正文流式刷新不会使当前拖动失效。 */
  version: string;
  cards: BoardCard[];
}

export interface MoveBoardCard {
  commandId: string;
  threadId: string;
  expectedVersion: string;
  /** auto 清除该卡的手动位置，恢复按状态排列。 */
  lane: BoardLane | 'auto';
  /** 省略时插入列尾。已就绪、已合并只能列内排序。 */
  beforeThreadId?: string;
}
