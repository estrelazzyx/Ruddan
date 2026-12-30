/**
 * 免打扰时段（FR-NTF-06）。起止是本地时间 HH:MM，按给定的时区算（默认主机的本地时间）。
 * 跨午夜的写法（22:00 到 08:00）表示「晚上十点之后、到第二天早上八点之前」。
 */
import type { QuietHours } from './types.ts';

export interface ResolvedQuietHours {
  enabled: boolean;
  startMinute: number;
  endMinute: number;
}

const CLOCK_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 解析 HH:MM，返回零点起的分钟数；格式不对返回 null。 */
export function parseClock(value: string): number | null {
  if (!CLOCK_PATTERN.test(value)) return null;
  const hours = Number(value.slice(0, 2));
  const minutes = Number(value.slice(3));
  return hours * 60 + minutes;
}

/**
 * 规范化设置。格式不对的当作没开：宁可多提醒，也不要因为一个写错的时间整天不出声。
 * 起止相同表示时段长度为零，等于没开。
 */
export function resolveQuietHours(quietHours: QuietHours, timeZone?: string): ResolvedQuietHours {
  const startMinute = parseClock(quietHours.start);
  const endMinute = parseClock(quietHours.end);
  if (!quietHours.enabled || startMinute === null || endMinute === null || startMinute === endMinute) {
    return { enabled: false, startMinute: 0, endMinute: 0 };
  }
  if (timeZone !== undefined && !timeZoneSupported(timeZone)) {
    return { enabled: false, startMinute: 0, endMinute: 0 };
  }
  return { enabled: true, startMinute, endMinute };
}

function timeZoneSupported(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** 一次核对只构造一个时区格式化器。本机时区直接读取 Date，避免在常规发送路径上反复构造。 */
function localClock(timeZone?: string): (at: number) => number {
  if (timeZone === undefined) return at => {
    const date = new Date(at);
    return date.getHours() * 60 + date.getMinutes();
  };
  const format = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return at => {
    let minute = 0;
    for (const part of format.formatToParts(at)) {
      if (part.type === 'hour') minute += Number(part.value) * 60;
      if (part.type === 'minute') minute += Number(part.value);
    }
    return minute;
  };
}

/** 这个时刻在不在免打扰时段里。 */
export function isQuietHours(at: number, quietHours: QuietHours, timeZone?: string): boolean {
  const window = resolveQuietHours(quietHours, timeZone);
  if (!window.enabled) return false;
  return inWindow(localClock(timeZone)(at), window);
}

function inWindow(minute: number, window: ResolvedQuietHours): boolean {
  if (window.startMinute < window.endMinute) return minute >= window.startMinute && minute < window.endMinute;
  // 跨午夜：起点之后，或者终点之前。
  return minute >= window.startMinute || minute < window.endMinute;
}

/**
 * 仅在合并窗口到期且仍需静音时计算。沿实际时间逐分检查，兼容跳时和回拨。
 * 若跳过整段非静音时间，继续寻找下一次结束。到达保底时限后由调用方再次核对。
 */
export function quietHoursEnd(at: number, quietHours: QuietHours, timeZone?: string): number | null {
  const window = resolveQuietHours(quietHours, timeZone);
  if (!window.enabled) return null;
  const minuteAt = localClock(timeZone);
  if (!inWindow(minuteAt(at), window)) return null;
  const minute = 60000;
  let next = Math.floor(at / minute) * minute;
  for (let i = 0; i < 48 * 60; i++) {
    next += minute;
    if (!inWindow(minuteAt(next), window)) break;
  }
  return next;
}
