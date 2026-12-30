import type { Db } from '../db.ts';

/**
 * 消息的送达状态（6.3.3）：一条消息写进了提供方的输入，不等于它被收到了。
 * 服务重启之后说不准某条消息有没有送到时，标成“未确认”，不冒重复发送的风险。
 */

export type DeliveryState =
  /** 命令已提交，还没写进提供方的输入。 */
  | 'pending'
  /** 已经写进提供方的输入，还没有它被消费的证据。 */
  | 'sent'
  /** 提供方确认收到了，或者在它之后开始了回合。 */
  | 'delivered'
  /** 确定没送到：没写出去，或者写的时候失败了。重发是安全的。 */
  | 'failed'
  /** 说不准有没有送到。不自动重发，由用户决定。之后拿到证据还能改成 delivered。 */
  | 'unconfirmed';

export type DeliveryEvent =
  | 'accepted'
  | 'written'
  | 'acknowledged'
  /** 提供方在这条消息之后开始了回合：它被消费了的证据。 */
  | 'turn-observed'
  | 'write-failed'
  | 'session-exited'
  | 'server-restarted';

// 没列出的组合一律保持原状：状态只往前走，不回退。所以同一个消息标识重试多少次，都不会被再发一遍。
const TRANSITIONS: Record<DeliveryState, Partial<Record<DeliveryEvent, DeliveryState>>> = {
  pending: {
    written: 'sent',
    acknowledged: 'delivered',
    'turn-observed': 'delivered',
    'write-failed': 'failed',
    'session-exited': 'failed',
    'server-restarted': 'failed',
  },
  sent: {
    acknowledged: 'delivered',
    'turn-observed': 'delivered',
    'write-failed': 'failed',
    'session-exited': 'unconfirmed',
    'server-restarted': 'unconfirmed',
  },
  delivered: {},
  failed: {},
  unconfirmed: { acknowledged: 'delivered', 'turn-observed': 'delivered' },
};

export function nextDeliveryState(state: DeliveryState, event: DeliveryEvent): DeliveryState {
  return TRANSITIONS[state][event] ?? state;
}

/** 只有确定没送到才可以直接重发。 */
export function isSafeToResend(state: DeliveryState): boolean {
  return state === 'failed';
}

export type ResendDecision =
  | { action: 'resend' }
  /** 还在路上，等着。 */
  | { action: 'wait' }
  /** 说不准有没有送到：不自动重发，交给用户决定。 */
  | { action: 'ask-user' }
  /** 已经送到了。 */
  | { action: 'none' };

export function decideResend(state: DeliveryState): ResendDecision {
  if (state === 'failed') return { action: 'resend' };
  if (state === 'unconfirmed') return { action: 'ask-user' };
  if (state === 'delivered') return { action: 'none' };
  return { action: 'wait' };
}

export type ChatSendDecision =
  | { action: 'send' }
  /** 终端里正有人操作：聊天面的消息先排队，不抢着往同一个输入里写。 */
  | { action: 'queue'; reason: 'terminal-active' };

/** 同一会话若仍在终端里运行，聊天面不得抢发消息（6.3.3）。 */
export function decideChatSend(input: { terminalActive: boolean }): ChatSendDecision {
  return input.terminalActive ? { action: 'queue', reason: 'terminal-active' } : { action: 'send' };
}

export interface DeliveryEntry {
  threadId: string;
  messageId: string;
  state: DeliveryState;
  updatedAt: number;
}

// 只追加，不改已经发布过的条目。
const SCHEMA: readonly string[] = [
  `CREATE TABLE message_delivery (
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    state TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, message_id)
  )`,
  `CREATE INDEX message_delivery_state ON message_delivery(state, updated_at)`,
];

interface DeliveryRow {
  thread_id: string;
  message_id: string;
  state: DeliveryState;
  updated_at: number;
}

const SELECT = 'SELECT thread_id, message_id, state, updated_at FROM message_delivery';

function toEntry(row: DeliveryRow): DeliveryEntry {
  return { threadId: row.thread_id, messageId: row.message_id, state: row.state, updatedAt: row.updated_at };
}

/** 每条消息的送达状态，落库保存。线程与消息的标识对它是透明的字符串。 */
export class MessageDelivery {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(deps: { db: Db; now?: () => number }) {
    this.db = deps.db;
    this.now = deps.now ?? Date.now;
    this.db.ensureSchema('handoff', SCHEMA);
  }

  state(threadId: string, messageId: string): DeliveryState | null {
    const row = this.db.raw
      .prepare(`${SELECT} WHERE thread_id = ? AND message_id = ?`)
      .get(threadId, messageId) as DeliveryRow | undefined;
    return row === undefined ? null : row.state;
  }

  list(threadId?: string): DeliveryEntry[] {
    const rows =
      threadId === undefined
        ? (this.db.raw.prepare(`${SELECT} ORDER BY thread_id, updated_at, message_id`).all() as unknown as DeliveryRow[])
        : (this.db.raw
            .prepare(`${SELECT} WHERE thread_id = ? ORDER BY updated_at, message_id`)
            .all(threadId) as unknown as DeliveryRow[]);
    return rows.map(toEntry);
  }

  /** 记一件事。消息还没登记过时，只有 accepted 会把它建出来；别的事被忽略，返回 null。 */
  record(threadId: string, messageId: string, event: DeliveryEvent): DeliveryState | null {
    const current = this.state(threadId, messageId);
    const at = this.now();
    if (current === null) {
      if (event !== 'accepted') return null;
      this.db.raw
        .prepare('INSERT OR IGNORE INTO message_delivery (thread_id, message_id, state, updated_at) VALUES (?, ?, ?, ?)')
        .run(threadId, messageId, 'pending', at);
      return 'pending';
    }
    const next = nextDeliveryState(current, event);
    if (next === current) return current;
    this.db.raw
      .prepare('UPDATE message_delivery SET state = ?, updated_at = ? WHERE thread_id = ? AND message_id = ?')
      .run(next, at, threadId, messageId);
    return next;
  }

  /**
   * 把一条还在等待的消息领走去发送，领到的一方才能写进提供方的输入。
   * 只有一条处于 pending 的消息能被领走，所以两个执行者同时处理同一个消息标识时，只有一个写得出去。
   */
  claimForSend(threadId: string, messageId: string): boolean {
    const changes = this.db.raw
      .prepare(
        "UPDATE message_delivery SET state = 'sent', updated_at = ? WHERE thread_id = ? AND message_id = ? AND state = 'pending'",
      )
      .run(this.now(), threadId, messageId).changes;
    return changes === 1;
  }

  /**
   * 启动时的恢复。重启前还没写出去的，确定没送到；已经写进去、但还没看到它被消费的，说不准，标成“未确认”。
   * 返回这两批，交给编排器写成事件告诉用户。
   */
  recover(): { failed: DeliveryEntry[]; unconfirmed: DeliveryEntry[] } {
    const at = this.now();
    const failed = this.list()
      .filter((entry) => entry.state === 'pending')
      .map((entry) => ({ ...entry, state: 'failed' as const, updatedAt: at }));
    const unconfirmed = this.list()
      .filter((entry) => entry.state === 'sent')
      .map((entry) => ({ ...entry, state: 'unconfirmed' as const, updatedAt: at }));
    this.db.raw.prepare("UPDATE message_delivery SET state = 'failed', updated_at = ? WHERE state = 'pending'").run(at);
    this.db.raw.prepare("UPDATE message_delivery SET state = 'unconfirmed', updated_at = ? WHERE state = 'sent'").run(at);
    return { failed, unconfirmed };
  }
}
