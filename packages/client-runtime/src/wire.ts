import type { PortNotification, RuntimeNames } from './types.ts';

/** 契约 v1 里服务端会主动推的三类「事件」通知。 */
export type EventNotificationType = 'thread.event' | 'thread.changed' | 'inbox.changed';

const EVENT_TYPES: ReadonlySet<string> = new Set<EventNotificationType>([
  'thread.event',
  'thread.changed',
  'inbox.changed',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 一条通知是哪一类事件；不是事件通知就返回 null。
 *
 * 契约 v1 的写法是 { method: 'event', params: { type: 'thread.event' | 'thread.changed' | 'inbox.changed', ... } }。
 * 也认两种旧写法，调用方不必关心对面是哪一版：类型直接当方法名（method: 'inbox.changed'），
 * 以及不带 type 的线程事件（{ method: 'event', params: 线程事件 }）。
 */
export function notificationType(notification: PortNotification, names: RuntimeNames): EventNotificationType | null {
  const method = notification.method;
  // 旧写法：类型直接当方法名。
  if (method === names.threadChanged) return 'thread.changed';
  if (method === names.inboxChanged) return 'inbox.changed';
  if (method !== names.threadEvent) return null;
  if (isRecord(notification.params) && EVENT_TYPES.has(notification.params['type'] as string)) {
    return notification.params['type'] as EventNotificationType;
  }
  return 'thread.event';
}
