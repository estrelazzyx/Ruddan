/**
 * 线程与收件箱共用的小工具：时间、字节数、标识符。纯逻辑。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { Locale } from '../../../lib/i18n/index.ts';

/** 狭窄列表只给相对时间留一小列，完整时间仍由 time 元素提供。 */
export function compactAge(at: number, now: number, en: boolean): string {
  const n = Math.max(0, Math.floor((now - at) / 60_000));
  if (!n) return en ? 'now' : '刚刚';
  if (n < 60) return n + (en ? 'm' : '分');
  return n < 1440 ? Math.floor(n / 60) + (en ? 'h' : '时') : Math.floor(n / 1440) + (en ? 'd' : '天');
}

/** “3 分钟前”“现在”。将来时间也能用（“42 分钟后”）。 */
export function formatRelativeTime(at: number, now: number, locale: Locale): string {
  const minutes = Math.round((now - at) / 60_000);
  const magnitude = Math.abs(minutes);
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const format = relative.format.bind(relative);
  if (magnitude < 1) return format(0, 'minute');
  if (magnitude < 60) return format(-minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return format(-hours, 'hour');
  return format(-Math.round(hours / 24), 'day');
}

export function formatBytes(bytes: number, locale: Locale): string {
  const mb = bytes / (1024 * 1024);
  const nf = new Intl.NumberFormat(locale, { maximumFractionDigits: mb < 10 ? 1 : 0 });
  if (mb < 1024) return `${nf.format(mb)} MB`;
  return `${nf.format(mb / 1024)} GB`;
}

/** 48_210 → “48,210”。按语言习惯加千分位，不缩写成“4.8万”，免得和旁边的“3,120”对不上。 */
export function formatCompact(value: number, locale: Locale): string {
  return new Intl.NumberFormat(locale, { notation: 'standard' }).format(value);
}

/** 每条消息一个，重发时沿用同一个（FR-THR-14）。 */
export function newClientId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function excerptText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 本地时间 HH:MM。 */
export function formatClock(at: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(new Date(at));
}
