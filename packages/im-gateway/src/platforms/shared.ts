import type { Platform, VerifyFailure } from '../verify.ts';
import type { PlatformEvent, PlatformReceipt, PlatformReply } from './types.ts';
export { cachedToken, invalidateToken, requestJson, tokenKey } from './http.ts';

export function jsonReply(value: unknown, status = 200): PlatformReply {
  return { status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(value) };
}

export function textReply(value: string, status = 200): PlatformReply {
  return { status, contentType: 'text/plain; charset=utf-8', body: value };
}

export function reject(reason: VerifyFailure): PlatformReceipt {
  const status = reason === 'unconfigured' ? 503 : reason === 'malformed' ? 400 : 401;
  return { ok: false, reason, reply: textReply('', status) };
}

export function ignored(platform: Platform, reply = textReply('')): PlatformReceipt {
  return { ok: true, event: { platform, eventId: '', kind: 'ignored', userId: null, chatId: '', text: '', challenge: null }, reply };
}

export function challenge(platform: Platform, value: unknown): PlatformReceipt {
  const event: PlatformEvent = { platform, eventId: '', kind: 'challenge', userId: null, chatId: '', text: '', challenge: value };
  return { ok: true, event, reply: jsonReply(value) };
}

export function postJson(value: unknown, bearer?: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(value),
  };
}

export function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function parseObject(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Malformed IM body');
  return parsed as Record<string, unknown>;
}
