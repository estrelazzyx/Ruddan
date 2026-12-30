import type { InboundMessage, NoticeKind } from '../model.ts';
import type { InboundRequest, PlatformSecret, VerifyFailure, VerifyOptions } from '../verify.ts';

/** One bot installation. Only the service loads these values, never the browser. */
export interface PlatformConfig extends PlatformSecret {
  botToken?: string;
  /** Used for /ruddan@botname commands in Telegram groups. */
  botUsername?: string;
  appId?: string;
  appSecret?: string;
  appKey?: string;
  robotCode?: string;
  cardTemplateId?: string;
  cardRouteKey?: string;
  cardSecret?: string;
  corpId?: string;
  agentId?: string;
  corpSecret?: string;
}

export type PlatformKey = Exclude<keyof PlatformConfig, 'platform'>;

export interface CallbackRequest extends InboundRequest {
  /** POST by default. Only WeCom uses GET for initial verification. */
  method?: string;
}

export interface PlatformEvent extends InboundMessage {
  /** Telegram topic ID or the timestamp of the Slack parent, never a channel ID. */
  topicId?: string;
  /** Stable within a bot installation. May be empty only for ignored events and challenges. */
  eventId: string;
  /** Some platforms can emit different events for the same chat message. Never used for button clicks. */
  messageId?: string;
  callbackId?: string;
}

export interface PlatformReply {
  status: number;
  contentType: string;
  /** Already serialized, including the empty body and plain text handshakes. */
  body: string;
}

export type PlatformReceipt =
  | { ok: true; event: PlatformEvent; reply: PlatformReply }
  | { ok: false; reason: VerifyFailure; reply: PlatformReply };

export interface PlatformDelivery {
  chatId: string;
  topicId?: string;
  /** 只用于普通进度查询。等待平台授权后、组装消息之前重新读取。 */
  readStatus?: () => string | null;
  text: string;
  approvalId?: string;
  /** Only DingTalk and WeCom offer a plain-command compatibility mode. */
  approvalCards?: boolean;
  locale?: 'zh' | 'en';
  privacy?: boolean;
  kind?: NoticeKind;
}

export interface SendOptions {
  /** Required deliberately. The library never falls back to the global HTTP client. */
  fetch: typeof fetch;
  signal?: AbortSignal;
  /** A stable per-service object when each delivery wraps fetch to re-check authorizations. */
  tokenScope?: object;
  /** The outbox row stays the same across explicit retries. Never use a task or approval ID here. */
  deliveryId?: string;
}

export interface PlatformAdapter {
  receive(config: PlatformConfig, request: CallbackRequest, options?: VerifyOptions): PlatformReceipt;
  send(config: PlatformConfig, message: PlatformDelivery, options: SendOptions): Promise<void>;
}
