/**
 * 追问队列（FR-THR-12、14；FR-WS-07）。
 * 用户在回合进行中发来的消息分两种：“引导当前回合”和“排队到下一回合”。
 * 消息先落库再送出，所以断线、重连、服务重启都不会丢；每条消息带幂等标识，重复提交不会送两遍。
 * 这里只决定“什么时候送哪条”，怎么送（写进会话，还是当作对未决请求的答复）由编排器决定。
 */
import { isLetter } from '../delivery.ts';
import type { Db } from '../db.ts';
import { writeIn } from '../workspace/db-util.ts';

/** steer：引导当前回合；queue：排队到下一回合。 */
export type FollowUpKind = 'steer' | 'queue';
export type MessageStatus = 'pending' | 'delivered' | 'cancelled';

const LIMITS = { text: 64 * 1024, key: 128, threadId: 128 } as const;

export interface QueuedMessage {
  id: number;
  threadId: string;
  messageKey: string;
  kind: FollowUpKind;
  text: string;
  status: MessageStatus;
  createdAt: number;
  deliveredAt: number | null;
}

/** 线程此刻的情况，由编排器在放行时如实提供。 */
export interface ThreadSituation {
  /** 回合正在进行中。 */
  busy: boolean;
  /** 有审批或提问等人回答。 */
  waiting: boolean;
}

/**
 * 提供方能力里与追问有关的几项。
 * TODO(contracts): ProviderCapabilities 还没有“回合进行中能否插话”这一项，先由调用方按驱动如实给出。
 */
export interface FollowUpCapabilities {
  /** 回合进行中也能插话（引导当前回合）。 */
  steerWhileRunning: boolean;
}

/** 现在该送出的一条消息。 */
export interface Delivery {
  messageId: number;
  messageKey: string;
  otherLetterIds?: string[];
  kind: FollowUpKind;
  text: string;
  /** send：作为一条新输入送出。feedback：线程正等人回答，这段文字是对那条请求的反馈（FR-PRM-05）。 */
  as: 'send' | 'feedback';
}

export type EnqueueResult =
  | { ok: true; message: QueuedMessage; duplicate: boolean }
  | { ok: false; code: 'invalid'; message: string };

interface MessageRow {
  id: number;
  thread_id: string;
  message_key: string;
  kind: string;
  text: string;
  status: string;
  created_at: number;
  delivered_at: number | null;
}

const SELECT = 'SELECT id, thread_id, message_key, kind, text, status, created_at, delivered_at FROM thread_messages';

function toMessage(row: MessageRow): QueuedMessage {
  const kind: FollowUpKind = row.kind === 'steer' ? 'steer' : 'queue';
  const status: MessageStatus = row.status === 'delivered' ? 'delivered' : row.status === 'cancelled' ? 'cancelled' : 'pending';
  return {
    id: row.id,
    threadId: row.thread_id,
    messageKey: row.message_key,
    kind,
    text: row.text,
    status,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

const isId = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');

export class MessageQueue {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * 收下一条追问。同一个幂等标识只会入队一次，重复提交返回最先入队的那条（FR-THR-14）。
   * 已经送出或取消的消息，用同一个标识再提交也不会重新入队。
   */
  enqueue(input: { threadId: string; kind: FollowUpKind; text: string; messageKey: string; at: number }): EnqueueResult {
    const { threadId, kind, text, messageKey } = input;
    const invalid = (message: string): EnqueueResult => ({ ok: false, code: 'invalid', message });
    if (!isId(threadId, LIMITS.threadId)) return invalid('threadId 不合法');
    if (kind !== 'steer' && kind !== 'queue') return invalid('kind 只能是 steer 或 queue');
    if (!isId(messageKey, LIMITS.key)) return invalid(`messageKey 必须是 1 到 ${LIMITS.key} 个字符`);
    if (typeof text !== 'string' || text.length > LIMITS.text || text.includes('\0')) {
      return invalid(`text 必须是不超过 ${LIMITS.text} 个字符的字符串`);
    }
    if (kind === 'queue' && text.length === 0) return invalid('排队到下一回合的消息不能是空的');
    return writeIn(this.db, () => {
      const existing = this.byKey(threadId, messageKey);
      if (existing !== null) return { ok: true, message: existing, duplicate: true };
      this.db.raw
        .prepare('INSERT INTO thread_messages (thread_id, message_key, kind, text, status, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
        .run(threadId, messageKey, kind, text, 'pending', input.at);
      const message = this.byKey(threadId, messageKey);
      if (message === null) throw new Error('消息没有写进去');
      return { ok: true, message, duplicate: false };
    });
  }

  /** 取消一条还没送出的追问。已经送出的取消不了，返回 null。 */
  cancel(threadId: string, messageKey: string, at: number): QueuedMessage | null {
    return writeIn(this.db, () => {
      const message = this.byKey(threadId, messageKey);
      if (message === null || message.status !== 'pending') return null;
      this.db.raw.prepare('UPDATE thread_messages SET status = ? WHERE id = ?').run('cancelled', message.id);
      return { ...message, status: 'cancelled', deliveredAt: null };
    });
  }

  byKey(threadId: string, messageKey: string): QueuedMessage | null {
    const row = this.db.raw.prepare(`${SELECT} WHERE thread_id = ? AND message_key = ?`).get(threadId, messageKey) as
      | MessageRow
      | undefined;
    return row === undefined ? null : toMessage(row);
  }

  /** 一次读取各线程的排队条数，不加载消息正文。 */
  pendingCounts(): Map<string, number> {
    const rows = this.db.raw.prepare(
      'SELECT thread_id, COUNT(*) AS total FROM thread_messages WHERE status = ? GROUP BY thread_id',
    ).all('pending') as unknown as { thread_id: string; total: number }[];
    return new Map(rows.map((row) => [row.thread_id, row.total]));
  }

  /** 等着送出的追问，按入队先后。 */
  pending(threadId: string): QueuedMessage[] {
    const rows = this.db.raw
      .prepare(`${SELECT} WHERE thread_id = ? AND status = ? ORDER BY id`)
      .all(threadId, 'pending') as unknown as MessageRow[];
    return rows.map(toMessage);
  }

  list(threadId: string): QueuedMessage[] {
    const rows = this.db.raw.prepare(`${SELECT} WHERE thread_id = ? ORDER BY id`).all(threadId) as unknown as MessageRow[];
    return rows.map(toMessage);
  }

  /** 最近送出的那条消息，“重试”用它（FR-THR-04）。 */
  lastDelivered(threadId: string): QueuedMessage | null {
    const row = this.db.raw
      .prepare(`${SELECT} WHERE thread_id = ? AND status = ? ORDER BY delivered_at DESC, id DESC LIMIT 1`)
      .get(threadId, 'delivered') as MessageRow | undefined;
    return row === undefined ? null : toMessage(row);
  }

  /**
   * 回合结束、会话空闲、请求处理完之后调用：取出此刻该送出的消息，并记为已送达。
   * 每条消息只会被取出一次。返回空数组表示现在什么都不该送。
   */
  drain(threadId: string, situation: ThreadSituation, capabilities: FollowUpCapabilities, at: number): Delivery[] {
    return writeIn(this.db, () => {
      // 检查点等没做完之前什么都不放行：追问、排队都排在它后面（FR-WS-07）。
      if (this.held(threadId)) return [];
      const pending = this.pending(threadId);
      if (pending.length === 0) return [];

      let chosen: QueuedMessage[];
      let as: Delivery['as'] = 'send';
      if (situation.waiting) {
        // 等人回答时输入的文字，等价于带着反馈回答那条请求（FR-PRM-05）。排队到下一回合的不受影响。
        const steer = pending.find((message) => message.kind === 'steer');
        if (steer === undefined) return [];
        chosen = [steer];
        as = 'feedback';
      } else if (situation.busy) {
        // 回合进行中：能插话的提供方上，“引导”立刻送出；不能插话的提供方上界面不该提供“引导”，
        // 万一来了也按排队处理，等回合结束。
        chosen = capabilities.steerWhileRunning ? pending.filter((message) => message.kind === 'steer') : [];
      } else {
        // 空闲：送最早的一条，它开启下一个回合；其余的等这个回合结束。
        const first = pending[0];
        if (first === undefined) return [];
        chosen = [first];
        // 同一个收件人空闲后只取一次连续的协作信件。普通追问、引导及大小上限均构成边界。
        if (first.kind === 'queue' && isLetter(first.messageKey)) {
          let size = first.text.length;
          for (let i = 1; i < pending.length && i < 32; i++) {
            const next = pending[i]!;
            if (next.kind !== 'queue' || !isLetter(next.messageKey)) break;
            size += 2 + next.text.length;
            if (size > LIMITS.text) break;
            chosen.push(next);
          }
        }
      }
      if (chosen.length === 0) return [];

      const mark = this.db.raw.prepare('UPDATE thread_messages SET status = ?, delivered_at = ? WHERE id = ?');
      if (chosen.length > 1 && !situation.busy && !situation.waiting) {
        for (const item of chosen) mark.run('delivered', at, item.id);
        const first = chosen[0]!;
        return [{ messageId: first.id, messageKey: first.messageKey, kind: first.kind, as,
          text: chosen.map(m => m.text).join('\n\n'), otherLetterIds: chosen.slice(1).map(m => m.messageKey) }];
      }
      return chosen.map((message) => {
        mark.run('delivered', at, message.id);
        return { messageId: message.id, messageKey: message.messageKey, kind: message.kind, text: message.text, as };
      });
    });
  }

  // ---------- 闸门（FR-WS-07） ----------

  /** 记下一件“没做完之前线程不得进入就绪”的事，例如回合结束后的检查点。 */
  hold(threadId: string, holdId: string, reason: string, at: number): void {
    writeIn(this.db, () => {
      this.db.raw
        .prepare('INSERT INTO thread_holds (thread_id, hold_id, reason, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(threadId, holdId, reason, at);
    });
  }

  /** 那件事做完了。返回是否真的撤掉了一个闸门。 */
  release(threadId: string, holdId: string): boolean {
    return writeIn(this.db, () => {
      const result = this.db.raw.prepare('DELETE FROM thread_holds WHERE thread_id = ? AND hold_id = ?').run(threadId, holdId);
      return Number(result.changes) > 0;
    });
  }

  held(threadId: string): boolean {
    const row = this.db.raw.prepare('SELECT 1 FROM thread_holds WHERE thread_id = ? LIMIT 1').get(threadId);
    return row !== undefined;
  }

  holds(threadId: string): { holdId: string; reason: string; createdAt: number }[] {
    const rows = this.db.raw
      .prepare('SELECT hold_id, reason, created_at FROM thread_holds WHERE thread_id = ? ORDER BY created_at, hold_id')
      .all(threadId) as unknown as { hold_id: string; reason: string; created_at: number }[];
    return rows.map((row) => ({ holdId: row.hold_id, reason: row.reason, createdAt: row.created_at }));
  }
}
