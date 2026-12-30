/**
 * Web Push（WP-10，FR-NTF-02、08）的类型。
 * 由用户自己的服务端直接发往浏览器推送服务，不经过 Ruddan 的云。
 */
import type { NotificationKind } from '@marina/contracts';

/** VAPID 的应用服务端密钥对，base64url。公钥是不带压缩的 65 字节（0x04 开头），私钥是 32 字节。 */
export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
}

/**
 * 浏览器登记上来的一个订阅。
 * endpoint 本身就是凭据：拿到它的人可以往这个浏览器推空消息。所以不要写进日志、不要外发。
 */
export interface PushSubscription {
  /** 服务端自己生成的标识。 */
  id: string;
  endpoint: string;
  /** 浏览器给出的加密密钥，base64url。p256dh 是 65 字节的公钥，auth 至少 16 字节。 */
  keys: { p256dh: string; auth: string };
  /** 登记它的设备；没有就是 null。 */
  deviceId: string | null;
  createdAt: number;
  /** 用户在浏览器里撤销或浏览器自己清理后，服务端发过去会得到 404 或 410，那时把它删掉。 */
  expiresAt: number | null;
}

export interface PushSubscriptionStore {
  put(subscription: PushSubscription): void;
  get(id: string): PushSubscription | null;
  list(): PushSubscription[];
  remove(id: string): boolean;
}

/** 订阅的来源：一个存储，或者一个返回当前订阅的函数。 */
export type SubscriptionSource = PushSubscriptionStore | (() => readonly PushSubscription[]);

/**
 * 要推给浏览器的内容。
 * 形状与 @marina/notify-core 的 NotificationContent 完全相同：那个包的 Sink 可以直接用本包的 createWebPushSink。
 * generic 为 true 时只有通用内容（隐私模式，FR-NTF-08）；本包不会往里加任何线程信息。
 */
export interface WebPushMessage {
  kind: NotificationKind;
  count: number;
  title: string;
  body: string;
  target: { threadId: string; itemId: string | null; environmentId: string } | null;
  afterCursor: number;
  /** 非连续批次相对游标的位置，超过上限时用 null 提示客户端打开完整历史。 */
  offsets?: string | null;
  generic: boolean;
}

/** RFC 8030 的紧急程度。推送服务在省电模式下可能只投递高紧急度的消息。 */
export type Urgency = 'very-low' | 'low' | 'normal' | 'high';

export type SendOutcome =
  | { ok: true; status: number }
  /** 这个订阅本身有问题：endpoint 不合法、密钥不对、内容太大。重试没有用，错误信息在 detail 里（不含秘密）。 */
  | { ok: false; reason: 'invalid'; detail: string }
  /** 404 或 410：这个订阅不存在了，应当删掉。 */
  | { ok: false; reason: 'gone'; status: number }
  /** 429：推得太快，过一会儿再试。 */
  | { ok: false; reason: 'rate_limited'; status: number; retryAfterMs: number | null }
  /** 400、401、403、413：推送服务拒绝了这个请求，重试没有用。 */
  | { ok: false; reason: 'rejected'; status: number }
  /** 其他非成功状态，多半是推送服务那边暂时有问题。 */
  | { ok: false; reason: 'unavailable'; status: number }
  /** 没联系上，或者超时。 */
  | { ok: false; reason: 'network' };

/** 发请求的函数。默认用全局的 fetch；测试里换成假的。 */
export type FetchLike = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: Uint8Array },
) => Promise<{ status: number; headers: { get(name: string): string | null } }>;

/** 本包唯一的错误类型。message 里永远不含 endpoint、密钥与令牌。 */
export class WebPushError extends Error {
  readonly code: WebPushErrorCode;

  constructor(code: WebPushErrorCode, message: string) {
    super(message);
    this.name = 'WebPushError';
    this.code = code;
  }
}

export type WebPushErrorCode =
  /** endpoint 不是合法的地址。 */
  | 'invalid_endpoint'
  /** 浏览器给的密钥不合法。 */
  | 'invalid_keys'
  /** VAPID 的密钥或主题不合法。 */
  | 'invalid_vapid'
  /** 内容太大，推不动。 */
  | 'payload_too_large'
  /** 所有订阅都没发出去。 */
  | 'unreachable';
