/**
 * 向一个订阅发一条加密的推送（RFC 8030）。
 * 这里只管「一个订阅、一条消息」：加密、带上 VAPID、POST、把推送服务的回答翻译成明确的结果。
 */
import { isLoopbackHostname } from './bytes.ts';
import { encryptPayload, type EncryptedPayload } from './encryption.ts';
import { createVapidAuthorization, validateVapidKeyPair } from './vapid.ts';
import { WebPushError, type FetchLike, type PushSubscription, type SendOutcome, type Urgency, type VapidKeyPair } from './types.ts';

/** 内容在推送服务那里最多保留多久（秒）。设备离线期间回来还能收到；更久的由队列对账兜底（FR-NTF-10、11）。 */
export const DEFAULT_TTL_SECONDS = 24 * 60 * 60;
export const DEFAULT_TIMEOUT_MS = 10_000;
const URGENCIES: readonly Urgency[] = ['very-low', 'low', 'normal', 'high'];
const TOPIC_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export interface SendOptions {
  ttlSeconds?: number;
  urgency?: Urgency;
  /** 同一主题的推送在设备上只留最新一条（RFC 8030 的 Topic 头）。 */
  topic?: string | null;
  timeoutMs?: number;
}

export interface SenderOptions {
  vapid: VapidKeyPair;
  /** 联系方式：mailto: 地址或 https 地址。 */
  subject: string;
  fetch?: FetchLike;
  now?: () => number;
  ttlSeconds?: number;
  timeoutMs?: number;
  /** JWT 的有效期（秒），最多 12 小时。 */
  vapidExpiresInSeconds?: number;
  /** 加密用的应用服务端密钥。不给就每条消息新生成一对。 */
  serverKeys?: VapidKeyPair;
}

export interface WebPushSender {
  /**
   * 发送。不抛错：这个订阅本身的问题返回 invalid，其余按推送服务的回答或网络情况返回。
   */
  send(subscription: PushSubscription, payload: Uint8Array, options?: SendOptions): Promise<SendOutcome>;
  /** 浏览器登记订阅时要交给 pushManager.subscribe 的 applicationServerKey。 */
  applicationServerKey(): string;
}

const defaultFetch: FetchLike = (url, init) =>
  fetch(url, { method: 'POST', headers: init.headers, redirect: 'error', body: new Uint8Array(init.body) });

/** endpoint 必须是 https；只有回环地址上允许 http（本机调试用的假推送服务）。 */
export function parseEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new WebPushError('invalid_endpoint', 'endpoint 不是一个合法的地址');
  }
  const local = url.protocol === 'http:' && isLoopbackHostname(url.hostname);
  if (url.protocol !== 'https:' && !local) {
    throw new WebPushError('invalid_endpoint', 'endpoint 必须是 https 地址');
  }
  if (url.username !== '' || url.password !== '') {
    throw new WebPushError('invalid_endpoint', 'endpoint 里不能带用户名或密码');
  }
  return url.toString();
}

function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null || value.trim() === '') return null;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export function outcomeFor(status: number, retryAfter: string | null, now: number): SendOutcome {
  if (status >= 200 && status < 300) return { ok: true, status };
  if (status === 404 || status === 410) return { ok: false, reason: 'gone', status };
  if (status === 429) return { ok: false, reason: 'rate_limited', status, retryAfterMs: parseRetryAfter(retryAfter, now) };
  if (status === 400 || status === 401 || status === 403 || status === 413) {
    return { ok: false, reason: 'rejected', status };
  }
  return { ok: false, reason: 'unavailable', status };
}

/** 等一个 Promise，最多等这么久。超时就拒绝，原请求任其结束。 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('超时')), ms);
    // 不让这个定时器单独把进程拖住。
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function createWebPushSender(options: SenderOptions): WebPushSender {
  // 自己这一边的配置有问题，启动时就要发现。
  validateVapidKeyPair(options.vapid);
  const now = options.now ?? Date.now;
  const doFetch = options.fetch ?? defaultFetch;
  const defaultTtl = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const defaultTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function send(subscription: PushSubscription, payload: Uint8Array, sendOptions: SendOptions = {}): Promise<SendOutcome> {
    const at = now();
    const urgency = sendOptions.urgency ?? 'normal';
    const topic = sendOptions.topic ?? null;
    if (!URGENCIES.includes(urgency)) {
      return { ok: false, reason: 'invalid', detail: `不认识的紧急程度：${urgency}` };
    }
    if (topic !== null && !TOPIC_PATTERN.test(topic)) {
      return { ok: false, reason: 'invalid', detail: 'Topic 必须是 1 到 32 个字母、数字、连字符或下划线' };
    }
    let endpoint: string;
    let encrypted: EncryptedPayload;
    let authorization: string;
    try {
      endpoint = parseEndpoint(subscription.endpoint);
      encrypted = encryptPayload(payload, subscription.keys, { serverKeys: options.serverKeys });
      authorization = createVapidAuthorization({
        endpoint,
        vapid: options.vapid,
        subject: options.subject,
        expiresInSeconds: options.vapidExpiresInSeconds,
        now: at,
      }).authorization;
    } catch (error) {
      if (error instanceof WebPushError) return { ok: false, reason: 'invalid', detail: error.message };
      throw error;
    }
    const headers: Record<string, string> = {
      TTL: String(Math.max(0, Math.floor(sendOptions.ttlSeconds ?? defaultTtl))),
      Urgency: urgency,
      'Content-Encoding': encrypted.contentEncoding,
      'Content-Type': 'application/octet-stream',
      Authorization: authorization,
    };
    if (topic !== null) headers['Topic'] = topic;

    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await withTimeout(
        doFetch(endpoint, { method: 'POST', headers, body: encrypted.body }),
        sendOptions.timeoutMs ?? defaultTimeout,
      );
    } catch {
      // 联系不上、超时、或者对方答的不是 HTTP。错误原文里可能带 endpoint，所以不带出去。
      return { ok: false, reason: 'network' };
    }
    return outcomeFor(response.status, response.headers.get('Retry-After'), now());
  }

  return { send, applicationServerKey: () => options.vapid.publicKey };
}
