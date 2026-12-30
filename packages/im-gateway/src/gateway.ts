/**
 * IM 机器人网关（FR-ORG-07、13、14；FR-PRM-10）。
 *
 * 派活、接收通知、在会话里审批。这是纯逻辑：HTTP 接收或长轮询由调用方做，拿到请求之后交给 handle。
 * - 审批只能由白名单里的人发起，由平台强制，不靠提示词；同一条待办只生效一次，连点也一样。
 * - 经机器人发起的线程固定是监督模式，带外部来源标记（FR-PRM-10、11）。
 * - 不依赖任何厂商云：密钥、白名单、留存记录都在调用方这一侧。经云中转的请求有明确的留存期，可查。
 */
import { approvalValue, parseInbound, renderNotification } from './model.ts';
import type { InboundMessage, Localized, NoticeInput, OutboundMessage, RenderOptions } from './model.ts';
import { verifyInbound } from './verify.ts';
import type { InboundRequest, Platform, PlatformSecret, VerifyFailure } from './verify.ts';
import type { PermissionMode } from '@marina/contracts';

/** 经机器人发起的线程固定是监督模式。写成常量是为了在契约给这个取值改名时编译不过。 */
const SUPERVISED = 'supervised' satisfies PermissionMode;

export interface ImActor {
  platform: Platform;
  userId: string;
}

/** 交给调用方去建线程、发消息。模式固定是监督。 */
export interface ImStartRequest {
  platform: Platform;
  chatId: string;
  actor: ImActor;
  prompt: string;
  project: string;
  environmentId: string;
  /** 命令里出现的 issue 引用（形如 `owner/repo#123`），原样带出去，由 pr-flow 解析成结构化引用。 */
  issueHints: string[];
  mode: typeof SUPERVISED;
  source: { origin: 'im'; triggerId: string; external: true };
}

export interface ApprovalDecision {
  inboxItemId: string;
  decision: 'approve' | 'reject';
  actor: ImActor;
}

/** 一条经过中转的请求的留存记录（FR-ORG-13）。只记元数据，不记内容。 */
export interface RelayRecord {
  id: string;
  platform: Platform;
  receivedAt: number;
  expiresAt: number;
  kind: InboundMessage['kind'];
}

export interface GatewayOptions {
  /** 白名单：这个人能不能在这个机器人上派活和审批。 */
  isAllowed: (actor: ImActor) => boolean;
  startThread: (request: ImStartRequest) => Promise<void> | void;
  decideApproval: (decision: ApprovalDecision) => Promise<void> | void;
  /** 这个机器人绑定的项目与环境，由用户在设置里指定。没有绑定时为 null，派活会被拒绝并提示。 */
  binding: { project: string; environmentId: string } | null;
  locale?: 'zh' | 'en';
  /** 隐私模式（FR-NTF-08）：开着时通知只发通用内容。 */
  privacyMode?: boolean | (() => boolean);
  /** 留存期，默认 7 天。 */
  retentionMs?: number;
  now?: () => number;
}

export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60_000;

export const REPLIES = {
  notAllowed: {
    zh: '无权操作：只有白名单里的人可以在聊天里派活或审批。',
    en: 'Not allowed: only allow-listed people can start work or approve from chat.',
  },
  noBinding: {
    zh: '这个机器人还没有绑定项目和环境。请先在 Ruddan 的设置里为它指定，再用「ruddan run …」派活。',
    en: 'This bot has no project and environment bound yet. Set them in Ruddan’s Settings, then use “ruddan run …”.',
  },
  emptyPrompt: { zh: '要做什么？用法：ruddan run <任务描述>', en: 'What should it do? Usage: ruddan run <task>' },
  badDecision: { zh: '待办标识不合法。', en: 'That item id is not valid.' },
  alreadyDecided: {
    zh: '这条待办已经处理过了，以第一次的答复为准。',
    en: 'This item was already handled; the first answer stands.',
  },
  statusFromHost: { zh: '请在连接到 Ruddan 主机的机器人中查询任务。', en: 'Check task status using a bot connected to a Ruddan host.' },
  unknownCommand: {
    zh: '不认识这个命令。可用：ruddan run <任务描述>、ruddan approve <待办标识>、ruddan reject <待办标识>。',
    en: 'Unknown command. Available: ruddan run <task>, ruddan approve <item>, ruddan reject <item>.',
  },
} satisfies Record<string, Localized>;

export type HandleResult =
  | { status: 'challenge'; response: unknown }
  | { status: 'rejected'; reason: VerifyFailure | 'not-allowed'; detail: string }
  | { status: 'ignored' }
  | { status: 'replied'; key: keyof typeof REPLIES; text: string }
  | { status: 'started'; prompt: string }
  | { status: 'decided'; inboxItemId: string; decision: 'approve' | 'reject' }
  | { status: 'already-decided'; inboxItemId: string };

export type Command =
  | { type: 'approval'; inboxItemId: string; decision: 'approve' | 'reject' }
  | { type: 'run'; prompt: string }
  | { type: 'status'; taskRef?: string }
  | { type: 'help' };

/** 去掉开头的提及（Slack 的 `<@U123>`、飞书的 `_user_1`）和斜杠。 */
export function normalizeCommandText(text: string): string {
  return text.trimStart().replace(/^(<@[^>\s]+>|@?_user_\d+)\s*/, '').replace(/^\//, '').trim();
}

/** 按钮回调数据：`approval:<待办标识>:<approve|reject>`。不是这个形状返回 null。 */
export function parseApprovalValue(value: string): Extract<Command, { type: 'approval' }> | null {
  const match = /^approval:([A-Za-z0-9_-]{1,128}):(approve|reject)$/.exec(value.trim());
  return match === null ? null : { type: 'approval', inboxItemId: match[1] ?? '', decision: match[2] === 'approve' ? 'approve' : 'reject' };
}

/** 文本命令：`ruddan run …`、`ruddan status [任务号]`、`ruddan approve <标识>`、`ruddan reject <标识>`。不是对机器人说的话返回 null。 */
export function parseCommand(text: string): Command | null {
  const normalized = normalizeCommandText(text);
  const match = /^(?:ruddan|marina)\s+(run|approve|reject|status)(?:\s+([\s\S]*))?$/i.exec(normalized);
  if (match === null) return /^(?:ruddan|marina)(\s|$)/i.test(normalized) ? { type: 'help' } : null;
  const verb = (match[1] ?? '').toLowerCase();
  const args = (match[2] ?? '').trim();
  if (verb === 'run') return { type: 'run', prompt: args };
  if (verb === 'status') {
    if (!args) return { type: 'status' };
    // 直接粘贴回执第一行时可以保留成对的方括号。
    const ref = args.startsWith('[') && args.endsWith(']') ? args.slice(1,-1) : args;
    return /^R-[0-9A-F]{10}$/i.test(ref) ? { type: 'status', taskRef: ref.toUpperCase() } : { type: 'help' };
  }
  if (args.length === 0 || args.length > 128) return { type: 'help' };
  return { type: 'approval', inboxItemId: args, decision: verb === 'approve' ? 'approve' : 'reject' };
}

/** 命令里形如 `owner/repo#123` 的 issue 引用。 */
export function issueHintsOf(text: string): string[] {
  return [...new Set(text.match(/\b[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*#\d+\b/g) ?? [])];
}

export class ImGateway {
  private readonly options: GatewayOptions;
  private readonly now: () => number;
  private readonly retentionMs: number;
  private readonly relayed: RelayRecord[] = [];
  /** 已经处理过的待办与处理的时间。同一条待办只生效一次；过了留存期的会清掉。 */
  private readonly decided = new Map<string, number>();
  private counter = 0;

  constructor(options: GatewayOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
  }

  /** 处理一条入站请求：先校验，再解析，再按命令分发。 */
  async handle(config: PlatformSecret, request: InboundRequest): Promise<HandleResult> {
    const verified = verifyInbound(config, request, { now: this.now() });
    if (!verified.ok) return { status: 'rejected', reason: verified.reason, detail: verified.detail };
    const message = parseInbound(config.platform, verified.payload);
    if (message.kind === 'ignored') return { status: 'ignored' };
    this.remember(message);
    if (message.kind === 'challenge') return { status: 'challenge', response: message.challenge };

    const command = message.kind === 'callback' ? parseApprovalValue(message.text) : parseCommand(message.text);
    if (command === null) return { status: 'ignored' };
    if (command.type === 'help') return this.replied('unknownCommand');

    // 认不出是谁发的，或者这个人不在白名单里：什么都不做，明说无权。
    if (message.userId === null || !this.options.isAllowed({ platform: message.platform, userId: message.userId })) {
      return this.replied('notAllowed');
    }
    const actor: ImActor = { platform: message.platform, userId: message.userId };
    if (command.type === 'approval') return this.approve(command, actor);
    if (command.type === 'status') return this.replied('statusFromHost');
    return this.run(command.prompt, message, actor);
  }

  /** 渲染一条待办通知。隐私模式下只有通用内容。 */
  render(platform: Platform, input: NoticeInput, options: RenderOptions = {}): OutboundMessage {
    const privacyMode =
      typeof this.options.privacyMode === 'function' ? this.options.privacyMode() : this.options.privacyMode === true;
    return renderNotification(platform, input, { locale: options.locale ?? this.options.locale, privacyMode: privacyMode || options.privacyMode });
  }

  /** 留存期内的中转记录，新的在后。 */
  retention(): readonly RelayRecord[] {
    this.prune();
    return [...this.relayed];
  }

  /** 清掉过了留存期的记录，返回清掉的中转记录条数。已处理待办的记录也按同一个留存期清掉。 */
  prune(): number {
    const at = this.now();
    // 过了留存期的待办本身早就不在了，它的记录也不必留着占地方。
    for (const [inboxItemId, decidedAt] of this.decided) {
      if (decidedAt + this.retentionMs <= at) this.decided.delete(inboxItemId);
    }
    const kept = this.relayed.filter((record) => record.expiresAt > at);
    const removed = this.relayed.length - kept.length;
    this.relayed.length = 0;
    this.relayed.push(...kept);
    return removed;
  }

  private replied(key: keyof typeof REPLIES): HandleResult {
    const locale = this.options.locale ?? 'zh';
    return { status: 'replied', key, text: REPLIES[key][locale] };
  }

  private remember(message: InboundMessage): void {
    const at = this.now();
    this.counter += 1;
    this.relayed.push({
      id: `relay-${this.counter}`,
      platform: message.platform,
      receivedAt: at,
      expiresAt: at + this.retentionMs,
      kind: message.kind,
    });
    this.prune();
  }

  private async approve(
    command: { inboxItemId: string; decision: 'approve' | 'reject' },
    actor: ImActor,
  ): Promise<HandleResult> {
    const inboxItemId = command.inboxItemId.trim();
    // 连点两下、或者换一台设备再点：以第一次的答复为准，不产生第二次生效。
    if (this.decided.has(inboxItemId)) return { status: 'already-decided', inboxItemId };
    this.decided.set(inboxItemId, this.now());
    try {
      await this.options.decideApproval({ inboxItemId, decision: command.decision, actor });
    } catch (error) {
      // 没能交上去就不算处理过，让人可以重试。
      this.decided.delete(inboxItemId);
      throw error;
    }
    return { status: 'decided', inboxItemId, decision: command.decision };
  }

  private async run(prompt: string, message: InboundMessage, actor: ImActor): Promise<HandleResult> {
    const text = prompt.trim();
    if (text.length === 0) return this.replied('emptyPrompt');
    const binding = this.options.binding;
    // 跑在哪个环境上必须由用户指定过；没有绑定就明说，不悄悄用本机。
    if (binding === null) return this.replied('noBinding');
    await this.options.startThread({
      platform: message.platform,
      chatId: message.chatId,
      actor,
      prompt: text,
      project: binding.project,
      environmentId: binding.environmentId,
      issueHints: issueHintsOf(text),
      mode: SUPERVISED,
      source: { origin: 'im', triggerId: `im:${message.platform}:${message.chatId}`, external: true },
    });
    return { status: 'started', prompt: text };
  }
}

/** 发通知时给按钮用的回调数据。 */
export { approvalValue };
