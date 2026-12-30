import type { NotificationKind } from './environment.ts';

/** 通知只负责提醒。是否仍可操作由当前收件箱决定。 */
export type Notice = {
  id: string;
  revision: number;
  kind: NotificationKind;
  threadId: string;
  itemId: string | null;
  threadTitle: string | null;
  at: number;
  state: 'pending' | 'acknowledged' | 'resolved';
};

export type PushStatus = {
  applicationServerKey: string | null;
  registered: boolean;
  canManage: boolean;
  /** 仅主机管理页面能看到联络地址与总订阅数。 */
  host?: { subject: string | null; count: number; cleanupPending: number };
};
export type BrowserPush = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  expiresAt?: number | null;
  applicationServerKey: string;
};
