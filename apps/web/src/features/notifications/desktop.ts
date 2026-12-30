import type { LocalNotice } from './engine.ts';

export type DesktopBridge = { postMessage: (message: Record<string, unknown>) => Promise<unknown> };
type DesktopWindow = {
  __marinaDesktop?: boolean;
  __marinaNotifications?: number;
  webkit?: { messageHandlers?: { marina?: DesktopBridge; ruddanNotificationsV1?: DesktopBridge } };
};

/** 只有带授权查询接口的桌面壳才能接收横幅。旧壳会在没有操作时自动请求系统权限。 */
export function desktopBridge(host: DesktopWindow = window as DesktopWindow): DesktopBridge | null {
  // Tauri 只注册通知通道，下载仍由本机下载回调接收。Swift 壳保留原协议。
  const ports = host.webkit?.messageHandlers;
  const alerts = ports?.ruddanNotificationsV1;
  if (typeof alerts?.postMessage === 'function') return alerts;
  const port = ports?.marina;
  return host.__marinaDesktop === true && host.__marinaNotifications === 1 && typeof port?.postMessage === 'function' ? port : null;
}

export async function desktopPermission(port: DesktopBridge, request = false): Promise<NotificationPermission> {
  const state = await port.postMessage({ type: request ? 'notification.request' : 'notification.status' });
  if (state === 'default' || state === 'granted' || state === 'denied') return state;
  throw new Error('无法读取系统通知权限');
}

export async function showDesktop(port: DesktopBridge, notice: LocalNotice) {
  const { title, body, path, tag, silent } = notice;
  await port.postMessage({ type: 'notify', title, body, path, tag, silent });
}
