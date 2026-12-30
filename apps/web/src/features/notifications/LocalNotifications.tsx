import { desktopBridge, showDesktop } from './desktop.ts';
import { readNoticeFeed, watchNotifications } from './feed.ts';
import { registrationId, rememberPush } from './push.ts';
/**
 * 把本机通知接到界面上（FR-NTF-01、03、08、09）：收件箱一有变化就重新读一遍，为新的待办发系统通知。
 * 只在页面在后台、并且浏览器允许时才发；页面在前台时界面自己会显示。
 * 规则都在 policy.ts 与 engine.ts 里，这里只负责接线和调用浏览器的 Notification。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useEffect, useMemo } from 'react';
import { useTransport } from '../../app/transport.tsx';
import { readDeviceSettings } from '../../lib/deviceSettings.ts';
import { inQuietHours } from './policy.ts';
import { useT } from '../../lib/i18n/index.ts';
import { navigate } from '../../lib/router.ts';
import type { NotificationKind, Transport } from '../../lib/transport.ts';
import { routeNotice } from './engine.ts';
import { useInboxEnvironments } from '../inbox/InboxEnvironments.tsx';
import { recordNotice } from './log.ts';
import { notificationMessages } from './messages.ts';

const GENERIC: Record<NotificationKind, 'notifyApproval' | 'notifyQuestion' | 'notifyReady' | 'notifyFailed' | 'notifyQuota'> = {
  approval: 'notifyApproval',
  question: 'notifyQuestion',
  ready: 'notifyReady',
  failed: 'notifyFailed',
  quota: 'notifyQuota',
};
const TITLED: Record<NotificationKind, 'notifyApprovalTitled' | 'notifyQuestionTitled' | 'notifyReadyTitled' | 'notifyFailedTitled' | 'notifyQuotaTitled'> = {
  approval: 'notifyApprovalTitled',
  question: 'notifyQuestionTitled',
  ready: 'notifyReadyTitled',
  failed: 'notifyFailedTitled',
  quota: 'notifyQuotaTitled',
};

export function LocalNotifications() {
  const transport = useTransport();
  const links = useInboxEnvironments();
  return <>
    <SourceNotifications transport={transport} environmentId={links?.directory.rootId} />
    {links?.hosts.map(host => host.transport.session &&
      (host.state === 'online' || host.state === 'offline') && host.transport.supports('notification.list') &&
      host.transport.supports('settings.get') && <SourceNotifications key={host.noticeKey}
        transport={host.transport} environmentId={host.id} noticeKey={host.noticeKey} />)}
  </>;
}

/** 保留每个连接自己的游标和分钟窗口，断线只暂停同步，不重建基线。 */
function SourceNotifications({ transport, environmentId, noticeKey }: {
  transport: Transport; environmentId?: string; noticeKey?: string;
}): null {
  const t = useT();
  const texts = useMemo(
    () => ({
      generic: (kind: NotificationKind): string => t(notificationMessages, GENERIC[kind]),
      titled: (kind: NotificationKind, title: string): string => t(notificationMessages, TITLED[kind], { title }),
      merged: (count: number): string => t(notificationMessages, 'notifyMerged', { count }),
      body: (): string => t(notificationMessages, 'notifyBody'),
    }),
    [t],
  );

  useEffect(() => {
    const desktop = desktopBridge();
    return watchNotifications(transport, {
      texts,
      items: async after => {
        const id = noticeKey ? undefined : registrationId(transport);
        if (id && transport.supports('push.status')) {
          const state = await transport.call('push.status', { id });
          if (!state.registered && registrationId(transport) === id) rememberPush(transport);
        }
        if (transport.supports('notification.list')) return readNoticeFeed(transport, after);
        return (await transport.call('inbox.list', {})).items;
      },
      policy: async () => (await transport.call('settings.get', {})).settings.notifications,
      canShow: () => {
        // 仅抑制本机横幅。继续推进每个环境的队列游标，解除静音不会补发旧提醒。
        const device = readDeviceSettings();
        if (device.pageNotifications === 'off' || inQuietHours(device.pageQuietHours, new Date())) return false;
        if (!noticeKey && transport.supports('push.status') && registrationId(transport)) return false;
        return desktop ? document.visibilityState === 'hidden' || !document.hasFocus()
          : document.visibilityState === 'hidden' && typeof Notification !== 'undefined' && Notification.permission === 'granted';
      },
      show: (raw) => {
        const silent = raw.silent || readDeviceSettings().pageNotifications === 'silent';
        const notice = routeNotice({ ...raw, silent }, environmentId, noticeKey);
        if (!transport.supports('notification.list')) recordNotice(notice);
        if (desktop) {
          void showDesktop(desktop, notice).catch(() => {}); // 系统通道不可用时仍能在通知记录中查看。
          return;
        }
        let shown: Notification;
        try { shown = new Notification(notice.title, { tag: notice.tag, body: notice.body, silent: notice.silent }); }
        catch { return; } // 只支持 Service Worker 通知的浏览器仍能在通知记录中看到待办。
        shown.onclick = () => {
          window.focus();
          shown.close();
          navigate(notice.path);
        };
      },
    });
  }, [transport, texts, environmentId, noticeKey]);

  return null;
}
