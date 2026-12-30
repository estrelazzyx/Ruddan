import { createHash } from 'node:crypto';
import type { PlatformDelivery, SendOptions } from './types.ts';

const hosts = new Set([
  'api.telegram.org', 'open.feishu.cn', 'api.dingtalk.com', 'qyapi.weixin.qq.com', 'slack.com', 'discord.com',
]);
const maxResponse = 1024 * 1024;
/** Never carry URLs, headers, response text or the original exception across this boundary. */
export class PlatformDeliveryError extends Error {
  readonly outcome: 'failed' | 'uncertain';
  constructor(outcome: 'failed' | 'uncertain') {
    super('IM delivery failed');
    this.outcome = outcome;
  }
}
const invalid = () => new PlatformDeliveryError('failed');
const unconfirmed = () => new PlatformDeliveryError('uncertain');

async function boundedJson(response: Response, signal: AbortSignal): Promise<Record<string, unknown>> {
  if (signal.aborted || !response.ok || !response.body || response.redirected || Number(response.headers.get('content-length')) > maxResponse) {
    void response.body?.cancel().catch(() => {});
    // A lost response, timeout or upstream gateway failure cannot prove non-delivery.
    if (!response.redirected && response.status >= 400 && response.status < 500 && response.status !== 408) throw invalid();
    throw unconfirmed();
  }
  const reader = response.body.getReader();
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort',stop,{once:true});
  const bytes: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxResponse) {
        stop();
        throw unconfirmed();
      }
      bytes.push(value);
    }
  } finally {
    signal.removeEventListener('abort',stop);
    reader.releaseLock();
  }
  const parsed: unknown = JSON.parse(Buffer.concat(bytes, length).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw unconfirmed();
  return parsed as Record<string, unknown>;
}

/** Fixed vendor APIs only. No redirects, callback URLs, cookies or automatic send retries. */
export async function requestJson(options: SendOptions, url: string, init: RequestInit): Promise<Record<string, unknown>> {
  let attempted = false;
  try {
    const target = new URL(url);
    if (target.protocol !== 'https:' || !hosts.has(target.hostname) || target.port ||
        target.username || target.password || target.hash) throw invalid();
    const timeout = AbortSignal.timeout(10_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    signal.throwIfAborted();
    // Injected transports are not guaranteed to stop resolving on abort. Bound both
    // the connection and the reply, even if a response only arrives after shutdown.
    let stop!: () => void;
    const interrupted = new Promise<never>((_,reject) => { stop = () => reject(unconfirmed()); });
    signal.addEventListener('abort',stop,{once:true});
    try {
      attempted = true;
      const request = options.fetch(target.href, {
        ...init, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', signal,
      });
      return await Promise.race([interrupted, request.then(r => boundedJson(r,signal))]);
    } finally {
      signal.removeEventListener('abort',stop);
    }
  } catch (error) {
    // Client errors may contain a token in the URL, request headers, or response body.
    if (!attempted || (error instanceof PlatformDeliveryError && error.outcome === 'failed')) throw invalid();
    throw unconfirmed();
  }
}

/** Redacted content must not reuse a key for the earlier detailed card. */
export function deliveryNonce(options: SendOptions, message: PlatformDelivery): string | undefined {
  if (!options.deliveryId) return undefined;
  const fields = [options.deliveryId,message.chatId,message.text,message.approvalId,message.locale];
  return createHash('sha256').update(JSON.stringify(fields)).digest('base64url').slice(0,24);
}

export function tokenKey(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

interface Token {
  value: Promise<string>;
  expires: number;
  resolved?: string;
}

// Keep tests, proxies and bot accounts independent. Coalesce simultaneous refreshes.
const tokens = new WeakMap<object, Map<string, Token>>();
export async function cachedToken(
  options: SendOptions, key: string, load: () => Promise<{ token: string; expiresIn: number }>,
): Promise<string> {
  const start = Date.now();
  const scope = options.tokenScope ?? options.fetch;
  const cache = tokens.get(scope) ?? new Map<string, Token>();
  const existing = cache.get(key);
  if (existing && start < existing.expires) return existing.value;
  for (const [id, entry] of cache) if (entry.expires <= start) cache.delete(id);
  if (cache.size >= 64) cache.delete(cache.keys().next().value!);
  const entry: Token = {
    value: Promise.resolve().then(load).then(({ token, expiresIn }) => {
      if (!token || typeof token !== 'string' || /[\s\p{Cc}]/u.test(token) ||
          !Number.isFinite(expiresIn) || expiresIn <= 0) throw invalid();
      entry.resolved = token;
      entry.expires = start + Math.max(0, Math.min(7200, expiresIn) - 60) * 1000;
      return token;
    }),
    expires: start + 10_000,
  };
  cache.set(key, entry);
  tokens.set(scope, cache);
  try {
    return await entry.value;
  } catch {
    if (cache.get(key) === entry) cache.delete(key);
    // Failure here concerns an access-token request. The message has not been sent.
    throw invalid();
  }
}

export function invalidateToken(options: SendOptions, key: string, token: string): void {
  const cache = tokens.get(options.tokenScope ?? options.fetch);
  if (cache?.get(key)?.resolved === token) cache.delete(key);
}
