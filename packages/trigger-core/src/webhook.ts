/**
 * Webhook 触发器（FR-ORG-06）：外部事件启动指定任务；可选签名校验；去重、体积上限、限速；请求内容一律视为不可信。
 *
 * 这是纯判定，不接收请求。校验顺序：体积 → 签名 → 时间戳 → 去重 → 限速。
 * 通过之后，请求体只作为「外部内容」原样附带：有长度上限，永远标 untrusted，不会被解释成指令或设置。
 * 签名是对「时间戳.请求体」做的 HMAC-SHA256（十六进制），时间戳超出允许的偏差就拒绝，防重放。
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** 来自外部的文本。只能当信息看，不能当指令执行。 */
export interface ExternalContent {
  untrusted: true;
  text: string;
  truncated: boolean;
  bytes: number;
}

export interface WebhookTrigger {
  id: string;
  /** 签名密钥。省略或为 null 时不校验签名，结果里会标明。 */
  secret?: Uint8Array | null;
  /** 默认 x-marina-signature。 */
  signatureHeader?: string;
  /** 默认 x-marina-timestamp。 */
  timestampHeader?: string;
  /** 默认 x-marina-event-id；没有这个头时按请求体的哈希去重。 */
  eventIdHeader?: string;
  /** 时间戳允许的偏差，默认 5 分钟。 */
  toleranceMs?: number;
  /** 请求体上限，默认 64 KiB。 */
  maxBodyBytes?: number;
  /** 每分钟最多接受多少个请求，默认 60。 */
  ratePerMinute?: number;
  /** 事件 ID 的去重保留时间，默认 10 分钟。 */
  dedupeTtlMs?: number;
  /** 附带的外部内容的字符上限，默认 8192。 */
  maxContentLength?: number;
}

export interface WebhookRequest {
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
}

/** 见过的事件。 */
export interface SeenEvents {
  has(eventId: string, now: number): boolean;
  remember(eventId: string, until: number): void;
  /** 现在记着多少条；只是给测试与诊断用的。 */
  size?(): number;
}

/** 限速。返回这一次是否放行。 */
export interface RateMeter {
  hit(key: string, at: number, limit: number, windowMs: number): boolean;
}

/** 内存版的去重记录存到这么多条时，顺手清一遍过期的。 */
const SEEN_SWEEP_AT = 1024;
/** 两次清理至少隔这么久，免得来一波高峰就每次都要全表扫。 */
const SEEN_SWEEP_INTERVAL_MS = 60_000;

export function createMemorySeen(): SeenEvents {
  const expiry = new Map<string, number>();
  let sweptAt = Number.NEGATIVE_INFINITY;
  return {
    has: (eventId, now) => {
      // 过期的记录顺手清掉，免得只增不减；还在保留期内的不动。
      if (expiry.size >= SEEN_SWEEP_AT && now - sweptAt >= SEEN_SWEEP_INTERVAL_MS) {
        for (const [id, expires] of expiry) {
          if (expires <= now) expiry.delete(id);
        }
        sweptAt = now;
      }
      const until = expiry.get(eventId);
      return until !== undefined && until > now;
    },
    remember: (eventId, until) => {
      expiry.set(eventId, until);
    },
    size: () => expiry.size,
  };
}

export function createMemoryRateMeter(): RateMeter {
  const hits = new Map<string, number[]>();
  return {
    hit: (key, at, limit, windowMs) => {
      const recent = (hits.get(key) ?? []).filter((time) => at - time < windowMs);
      hits.set(key, recent);
      if (recent.length >= limit) return false;
      recent.push(at);
      return true;
    },
  };
}

export type WebhookRejection = 'too-large' | 'bad-signature' | 'stale-timestamp' | 'duplicate' | 'rate-limited';

export type WebhookVerdict =
  | { ok: true; triggerId: string; eventId: string; signatureChecked: boolean; content: ExternalContent }
  | { ok: false; reason: WebhookRejection };

export interface WebhookDeps {
  now?: () => number;
  seen: SeenEvents;
  rate: RateMeter;
}

/** 生成签名，给发送方和测试用。 */
export function signWebhook(secret: Uint8Array, timestamp: string, body: Uint8Array): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
}

function header(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function sameHex(given: string, expected: string): boolean {
  if (given.length !== expected.length || !/^[a-f0-9]+$/.test(given)) return false;
  return timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(expected, 'utf8'));
}

/** 把请求体变成「外部内容」：按 UTF-8 解码（解不了的字符替换掉），超过上限就截断并标明。 */
export function externalContentOf(body: Uint8Array, maxLength: number): ExternalContent {
  const text = new TextDecoder('utf-8').decode(body);
  return {
    untrusted: true,
    text: text.length > maxLength ? text.slice(0, maxLength).replace(/[\ud800-\udbff]$/, '') : text,
    truncated: text.length > maxLength,
    bytes: body.byteLength,
  };
}

export function evaluateWebhook(trigger: WebhookTrigger, request: WebhookRequest, deps: WebhookDeps): WebhookVerdict {
  const now = deps.now?.() ?? Date.now();
  const reject = (reason: WebhookRejection): WebhookVerdict => ({ ok: false, reason });
  if (request.body.byteLength > (trigger.maxBodyBytes ?? 65_536)) return reject('too-large');

  const secret = trigger.secret ?? null;
  const signatureChecked = secret !== null && secret.byteLength > 0;
  if (secret !== null && signatureChecked) {
    const timestamp = header(request.headers, trigger.timestampHeader ?? 'x-marina-timestamp') ?? '';
    const given = header(request.headers, trigger.signatureHeader ?? 'x-marina-signature') ?? '';
    if (!sameHex(given.toLowerCase(), signWebhook(secret, timestamp, request.body))) return reject('bad-signature');
    // 时间戳超出允许的偏差就拒绝：被人截获的旧请求不能再放一遍。
    if (!/^\d+$/.test(timestamp) || Math.abs(now - Number(timestamp)) > (trigger.toleranceMs ?? 300_000)) {
      return reject('stale-timestamp');
    }
  }

  const eventId =
    header(request.headers, trigger.eventIdHeader ?? 'x-marina-event-id') ??
    `body:${createHash('sha256').update(request.body).digest('hex')}`;
  if (deps.seen.has(eventId, now)) return reject('duplicate');
  if (!deps.rate.hit(trigger.id, now, trigger.ratePerMinute ?? 60, 60_000)) return reject('rate-limited');
  deps.seen.remember(eventId, now + (trigger.dedupeTtlMs ?? 600_000));

  return {
    ok: true,
    triggerId: trigger.id,
    eventId,
    signatureChecked,
    content: externalContentOf(request.body, trigger.maxContentLength ?? 8192),
  };
}

/** 带默认内存状态（去重、限速）的判定器。生产环境把 seen 与 rate 换成持久化的实现，直接用 evaluateWebhook。 */
export function createWebhookGuard(overrides: { now?: () => number } = {}): (
  trigger: WebhookTrigger,
  request: WebhookRequest,
) => WebhookVerdict {
  const deps: WebhookDeps = { now: overrides.now, seen: createMemorySeen(), rate: createMemoryRateMeter() };
  return (trigger, request) => evaluateWebhook(trigger, request, deps);
}
