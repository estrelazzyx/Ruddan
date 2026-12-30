import type { LocalNotice } from './engine.ts';

export type DesktopBridge = { postMessage: (message: Record<string, unknown>) => Promise<unknown> };
type DesktopWindow = {
  __marinaDesktop?: boolean;
  __marinaNotifications?: number;
  webkit?: { messageHandlers?: { marina?: DesktopBridge } };
};

/** 只有带授权查询接口的桌面壳才能接收横幅。旧壳会在没有操作时自动请求系统权限。 */
export function desktopBridge(host: DesktopWindow = window as DesktopWindow): DesktopBridge | null {
  const port = host.webkit?.messageHandlers?.marina;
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
