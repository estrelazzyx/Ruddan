/**
 * 邮箱加唤醒（FR-ORG-11）。
 *
 * 协调者与工作者之间不轮询：消息先落到收件人的邮箱，再唤醒对方去取。同一收件人在它取信之前只唤醒一次。
 * 这里没有任何定时器，也没有轮询循环。
 * 不向终端型智能体的输入框注入文字：唤醒一个终端型智能体就等于替它打字，所以发给它的信只留在邮箱里，
 * 由它自己通过结构化通道来取。
 */

export interface MailMessage {
  id: string;
  to: string;
  from: string;
  body: string;
  at: number;
}

export interface Letter {
  from: string;
  body: string;
}

export type SendResult =
  | { accepted: true; woke: boolean; message: MailMessage }
  /** 信已经放进对方的邮箱，但没有唤醒它。 */
  | { accepted: false; reason: 'terminal-agent'; message: MailMessage };

export interface MailboxOptions {
  now?: () => number;
  /** 唤醒一个收件人。 */
  wake?: (recipientId: string) => void;
  /** 这个收件人是不是终端型智能体。 */
  isTerminalAgent?: (recipientId: string) => boolean;
  /** 生成消息标识。 */
  newId?: () => string;
}

let counter = 0;

export class Mailboxes {
  private readonly queues = new Map<string, MailMessage[]>();
  /** 已经被唤醒、还没有来取信的收件人。 */
  private readonly awaitingPickup = new Set<string>();
  private readonly now: () => number;
  private readonly wake: ((recipientId: string) => void) | undefined;
  private readonly isTerminalAgent: (recipientId: string) => boolean;
  private readonly newId: () => string;
  private wakeCalls = 0;

  constructor(options: MailboxOptions = {}) {
    this.now = options.now ?? Date.now;
    this.wake = options.wake;
    this.isTerminalAgent = options.isTerminalAgent ?? (() => false);
    this.newId = options.newId ?? (() => `mail-${++counter}`);
  }

  send(to: string, letter: Letter): SendResult {
    const message: MailMessage = { id: this.newId(), to, from: letter.from, body: letter.body, at: this.now() };
    const queue = this.queues.get(to) ?? [];
    queue.push(message);
    this.queues.set(to, queue);
    if (this.isTerminalAgent(to)) return { accepted: false, reason: 'terminal-agent', message };
    if (this.awaitingPickup.has(to)) return { accepted: true, woke: false, message };
    this.awaitingPickup.add(to);
    this.wakeCalls += 1;
    this.wake?.(to);
    return { accepted: true, woke: true, message };
  }

  /** 取走全部信件，按到达顺序。取走即确认。 */
  drain(recipientId: string): MailMessage[] {
    const queue = this.queues.get(recipientId) ?? [];
    this.queues.set(recipientId, []);
    this.awaitingPickup.delete(recipientId);
    return queue;
  }

  /** 只看不取。 */
  peek(recipientId: string): readonly MailMessage[] {
    return this.queues.get(recipientId) ?? [];
  }

  pending(recipientId: string): number {
    return this.queues.get(recipientId)?.length ?? 0;
  }

  totalWakeCalls(): number {
    return this.wakeCalls;
  }
}
