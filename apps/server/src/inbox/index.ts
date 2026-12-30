/**
 * 待办收件箱模块对外的入口（WP-8）。编排器与传输层只跟这个类打交道。
 * 投影、稍后处理、略过、inbox.changed 在 board.ts；提问卡在 card.ts。
 */
import type { ThreadSummary } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { Store } from '../store.ts';
import {
  InboxBoard,
  type ApprovalDetails,
  type BoardDeps,
  type DismissResult,
  type InboxChange,
  type InboxEntry,
  type InboxItemKind,
  type InboxListing,
  type SnoozeResult,
} from './board.ts';
import { buildQuestionCard, type QuestionCard } from './card.ts';
import { INBOX_SCHEMA } from './schema.ts';

export interface InboxSource {
  store: Store;
  environment: { id: string; name: string };
  projectOf?(threadId: string): string | null;
  approvalOf?(threadId: string, requestId: string): ApprovalDetails | null;
  reviewable?(thread: ThreadSummary, context: { projectRoot: string | null }): boolean;
}

export class Inbox {
  private readonly board: InboxBoard;

  constructor(db: Db, source: InboxSource, deps: BoardDeps = {}) {
    db.ensureSchema('inbox', INBOX_SCHEMA);
    this.board = new InboxBoard(db, source, deps);
  }

  /** 首屏的待办队列：四类待办的汇总，带修订号。对应契约里的 inbox.list。 */
  list(options: { includeSnoozed?: boolean; kinds?: readonly InboxItemKind[]; projectRoot?: string } = {}): InboxListing {
    return this.board.list(options);
  }

  /** 当前看得到的待办。 */
  visible(): InboxEntry[] {
    return this.board.visible();
  }

  /** 稍后处理，到点重新出现（FR-INB-08）。对应契约里的 inbox.snooze。 */
  snooze(key: string, until: number): SnoozeResult {
    return this.board.snooze(key, until);
  }

  unsnooze(key: string): boolean {
    return this.board.unsnooze(key);
  }

  /** 略过一项状态类待办。审批与提问不能略过。 */
  dismiss(key: string): DismissResult {
    return this.board.dismiss(key);
  }

  /**
   * FR-INB-10：一段等待没有唤醒源、超时了，升级成一条待办，返回它的标识。
   * 接法：唤醒模块 `new WakeManager({ …, escalate: (escalation) => inbox.raise(escalation) })`。
   */
  raise(escalation: { threadId: string; reason: string; since: number; waitedMs: number; summary?: string }, at?: number): string | null {
    return this.board.raise(escalation, at);
  }

  /**
   * 这段等待有了着落，把升级出来的待办收尾。
   * 接法：唤醒模块的 `onWake: (wake) => { …; if (wake.escalationId !== null) inbox.resolve(wake.escalationId, 'woken') }`。
   */
  resolve(id: string, resolution: string): boolean {
    return this.board.resolve(id, resolution);
  }

  /** 线程归档或恢复时，把它名下升级出来、还没收尾的待办全部收尾。 */
  resolveThread(threadId: string, resolution: string): number {
    return this.board.resolveThread(threadId, resolution);
  }

  /**
   * 有事件提交之后调一次：重新对账，有变化才发出 inbox.changed（FR-INB-06）。
   * 接法只有一行：orchestrator.subscribe(() => inbox.refresh())。
   * 启动后的第一次只建立基线，不通知。
   */
  refresh(): InboxChange | null {
    return this.board.refresh();
  }

  /** 订阅收件箱的变化，转成给各设备的 inbox.changed 通知。 */
  subscribe(listener: (change: InboxChange) => void): () => void {
    return this.board.subscribe(listener);
  }

  /** 由提供方的原话构造提问卡（FR-INB-11）。原话没有内容时返回 null，不要生成待办。 */
  questionCard(input: { text: unknown; options?: unknown; recommendedOptionId?: unknown }): QuestionCard | null {
    return buildQuestionCard(input);
  }
}
