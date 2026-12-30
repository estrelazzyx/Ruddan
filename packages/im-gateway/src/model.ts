/**
 * 六个平台的入站解析与出站渲染（FR-ORG-07）。
 *
 * 下方纯函数兼容早期的 JSON 形态。真实回调、平台握手与投递请走 platforms/index.ts。
 * 外部请求不能跳过 receivePlatform 的验签、目标应用和用户字段检查。
 */
import { messagePayload, safeContent } from './platforms/payloads.ts';
export { approvalValue } from './platforms/payloads.ts';
import type { Platform } from './verify.ts';

export interface Localized {
  readonly zh: string;
  readonly en: string;
}

export type InboundKind = 'message' | 'callback' | 'challenge' | 'ignored';

export interface InboundMessage {
  platform: Platform;
  kind: InboundKind;
  /** 会话标识，回复发回这里。 */
  chatId: string;
  /** 发件人在这个平台上的标识；拿不到时为 null。 */
  userId: string | null;
  /** 文本消息的正文；按钮回调时是回调数据。 */
  text: string;
  /** 平台要求原样回显的握手应答；不是握手时为 null。 */
  challenge: unknown;
}

type Json = Record<string, unknown>;

function json(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Json) : null;
  } catch {
    return null;
  }
}

const obj = (value: unknown): Json => (typeof value === 'object' && value !== null ? (value as Json) : {});
const str = (value: unknown): string =>
  typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';

const ignored = (platform: Platform): InboundMessage => ({
  platform,
  kind: 'ignored',
  chatId: '',
  userId: null,
  text: '',
  challenge: null,
});

/** 把 Discord 斜杠命令的选项摊平成一行文字，例如 `ruddan run 给登录补测试`。 */
function flattenDiscordOptions(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  const out: string[] = [];
  for (const entry of options) {
    const option = obj(entry);
    if (Array.isArray(option.options)) {
      if (str(option.name).length > 0) out.push(str(option.name));
      out.push(...flattenDiscordOptions(option.options));
    } else {
      out.push(str(option.value).length > 0 ? str(option.value) : str(option.name));
    }
  }
  return out;
}

/** 从校验（必要时还有解密）之后的 JSON 文本里取出统一的消息。认不出的形态返回 ignored。 */
export function parseInbound(platform: Platform, payload: string): InboundMessage {
  const body = json(payload) ?? {};
  switch (platform) {
    case 'slack': {
      if (body.type === 'url_verification') {
        return { platform, kind: 'challenge', chatId: '', userId: null, text: '', challenge: { challenge: str(body.challenge) } };
      }
      if (body.type === 'block_actions' || body.type === 'interactive_message') {
        const action = obj(Array.isArray(body.actions) ? body.actions[0] : undefined);
        return {
          platform,
          kind: 'callback',
          chatId: str(obj(body.channel).id) || str(obj(body.container).channel_id),
          userId: str(obj(body.user).id) || null,
          text: str(action.value) || str(action.action_id),
          challenge: null,
        };
      }
      if (body.type === 'event_callback') {
        const event = obj(body.event);
        // 机器人自己发的、或者带子类型的事件（进了消息、点了链接等）不是在跟机器人说话。
        if (event.type !== 'message' || event.bot_id !== undefined || event.subtype !== undefined) return ignored(platform);
        return { platform, kind: 'message', chatId: str(event.channel), userId: str(event.user) || null, text: str(event.text), challenge: null };
      }
      return ignored(platform);
    }
    case 'discord': {
      const userId = str(obj(obj(body.member).user).id) || str(obj(body.user).id) || null;
      if (body.type === 1) {
        return { platform, kind: 'challenge', chatId: '', userId: null, text: '', challenge: { type: 1 } };
      }
      if (body.type === 2) {
        const data = obj(body.data);
        const text = [str(data.name), ...flattenDiscordOptions(data.options)].filter((part) => part.length > 0).join(' ');
        return { platform, kind: 'message', chatId: str(body.channel_id), userId, text, challenge: null };
      }
      if (body.type === 3) {
        return { platform, kind: 'callback', chatId: str(body.channel_id), userId, text: str(obj(body.data).custom_id), challenge: null };
      }
      return ignored(platform);
    }
    case 'telegram': {
      const callback = obj(body.callback_query);
      if (str(callback.data).length > 0) {
        return {
          platform,
          kind: 'callback',
          chatId: str(obj(obj(callback.message).chat).id),
          userId: str(obj(callback.from).id) || null,
          text: str(callback.data),
          challenge: null,
        };
      }
      const message = obj(body.message);
      if (str(message.text).length > 0) {
        return {
          platform,
          kind: 'message',
          chatId: str(obj(message.chat).id),
          userId: str(obj(message.from).id) || null,
          text: str(message.text),
          challenge: null,
        };
      }
      return ignored(platform);
    }
    case 'feishu': {
      const type = str(body.type);
      if (type === 'url_verification') {
        return { platform, kind: 'challenge', chatId: '', userId: null, text: '', challenge: { challenge: str(body.challenge) } };
      }
      if (type.startsWith('card.action')) {
        // 按钮的值是我们自己发出去的 { marina: '…' }。
        const value = obj(obj(body.action).value);
        return {
          platform,
          kind: 'callback',
          chatId: str(body.open_chat_id) || str(obj(body.context).open_chat_id),
          userId: str(body.open_id) || str(body.user_id) || null,
          text: str(value.marina),
          challenge: null,
        };
      }
      if (str(obj(body.header).event_type) === 'im.message.receive_v1') {
        const event = obj(body.event);
        const message = obj(event.message);
        return {
          platform,
          kind: 'message',
          chatId: str(message.chat_id),
          userId: str(obj(obj(event.sender).sender_id).open_id) || null,
          text: str(obj(json(str(message.content)) ?? {}).text),
          challenge: null,
        };
      }
      if (type === 'message') {
        return {
          platform,
          kind: 'message',
          chatId: str(body.open_chat_id),
          userId: str(body.open_id) || null,
          text: str(body.text),
          challenge: null,
        };
      }
      return ignored(platform);
    }
    case 'dingtalk': {
      const text = str(obj(body.text).content);
      if (text.length === 0) return ignored(platform);
      return {
        platform,
        kind: 'message',
        chatId: str(body.conversationId) || str(body.openConversationId),
        userId: str(body.senderStaffId) || str(body.senderId) || null,
        text,
        challenge: null,
      };
    }
    case 'wecom': {
      const text = str(obj(body.text).content);
      const userId = str(obj(body.from).userid) || str(body.userid) || null;
      if (text.length === 0) return ignored(platform);
      return {
        platform,
        kind: 'message',
        chatId: str(body.chatid) || userId || '',
        userId,
        text,
        challenge: null,
      };
    }
  }
}

export type NoticeKind = 'approval' | 'question' | 'ready' | 'failed' | 'rateLimited';

export interface NoticeInput {
  kind: NoticeKind;
  threadTitle: string;
  projectName: string;
  /** 审批或提问的待办标识；其他类型为 null，不带按钮。 */
  inboxItemId: string | null;
  /** 一句话摘要，例如要执行的命令。隐私模式下不发送。 */
  summary: string | null;
}

export interface RenderOptions {
  locale?: 'zh' | 'en';
  /** 隐私模式（FR-NTF-08）：只发通用内容，不带线程标题、项目名、摘要，也不带按钮。 */
  privacyMode?: boolean;
}

export interface OutboundMessage {
  /** 纯文本形态，所有平台都能用。 */
  text: string;
  /** 这个平台自己的消息体。 */
  payload: unknown;
}

const NOTICE_TITLE: Record<NoticeKind, Localized> = {
  approval: { zh: '需要你审批', en: 'Approval needed' },
  question: { zh: '智能体有一个问题', en: 'The agent has a question' },
  ready: { zh: '线程已就绪', en: 'Thread ready' },
  failed: { zh: '线程失败了', en: 'Thread failed' },
  rateLimited: { zh: '额度用尽了', en: 'Quota exhausted' },
};

/** 隐私模式下的通用内容：只有事件类型，不带线程标题、项目名和代码（FR-NTF-03、08）。 */
export const GENERIC_NOTICE: Record<NoticeKind, Localized> = {
  approval: { zh: '有一个待审批。解锁后打开 Ruddan 查看详情。', en: 'There is an approval waiting. Unlock and open Ruddan for details.' },
  question: { zh: '有一个待回答的问题。解锁后打开 Ruddan 查看详情。', en: 'There is a question waiting. Unlock and open Ruddan for details.' },
  ready: { zh: '有一个线程就绪了。打开 Ruddan 查看。', en: 'A thread is ready. Open Ruddan to see it.' },
  failed: { zh: '有一个线程失败了。打开 Ruddan 查看。', en: 'A thread failed. Open Ruddan to see it.' },
  rateLimited: { zh: '有智能体的额度用尽了。', en: 'An agent has run out of quota.' },
};

/** The local preview and HTTP delivery share the same wire fields and privacy defaults. */
export function renderNotification(platform: Platform, input: NoticeInput, options: RenderOptions = {}): OutboundMessage {
  const locale = options.locale ?? 'zh';
  if (options.privacyMode) {
    const text = GENERIC_NOTICE[input.kind][locale];
    return { text, payload: messagePayload(platform, { text, locale }) };
  }
  const title = NOTICE_TITLE[input.kind][locale];
  const summary = input.summary === null ? '' : `\n${input.summary}`;
  const text = `${title}：${input.threadTitle}（${input.projectName}）${summary}`;
  const actionable = input.kind === 'approval' || input.kind === 'question';
  const id = input.inboxItemId;
  const approvalId = actionable && id && /^[A-Za-z0-9_-]{1,40}$/.test(id) ? id : undefined;
  const safe = safeContent(platform, { text, locale, approvalId });
  const payload = messagePayload(platform, safe);
  return { text: typeof payload.text === 'object' ? payload.text.content : safe.text, payload };
}
