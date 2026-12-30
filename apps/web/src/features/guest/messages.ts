/**
 * 访客视图的文案（FR-RMT-10）。
 *
 * 相对路径 import 一律带扩展名。
 */
import { defineMessages } from '../../lib/i18n/index.ts';

export const guestMessages = defineMessages({
  'zh-CN': {
    badge: '只读访客',
    connecting: '正在连接…',
    connected: '已连接',
    disconnected: '连接已断开',
    connectingHint: '正在用链接里的凭据换一条只读的连接。',
    deadTitle: '这条链接已经失效',
    deadBody: '它可能已经被关闭，或者闲置太久了。请让分享的人重新生成一条。',
    offlineTitle: '连不上分享这一页的 Ruddan',
    offlineBody: '请确认那台机器还开着，并且网络是通的。',
    retry: '重试',
    localTitle: '这是本机地址',
    localBody: '访客链接是给别的设备用的。在这台机器上你本来就能看全部线程，用不着它。',
    openThreads: '打开线程列表',
    missingTitle: '找不到被分享的线程',
    missingBody: '它可能已经被删除。',
    pendingLabel: '在等这台机器的主人处理',
    kindWaiting: '就绪待查看',
    footer: '你只能看这一个线程，不能发言，也不能操作。',
    loadFailed: '内容没加载出来。',
  },
  en: {
    badge: 'Read-only guest',
    connecting: 'Connecting…',
    connected: 'Connected',
    disconnected: 'Disconnected',
    connectingHint: 'Trading the credential in this link for a read-only connection.',
    deadTitle: 'This link no longer works',
    deadBody: 'It may have been closed, or left unused for too long. Ask the person who shared it for a new one.',
    offlineTitle: 'Cannot reach the Ruddan that shared this page',
    offlineBody: 'Check that the machine is still on and that the network is reachable.',
    retry: 'Retry',
    localTitle: 'This is the machine itself',
    localBody: 'A guest link is for other devices. On this machine you can already see every thread.',
    openThreads: 'Open threads',
    missingTitle: 'The shared thread cannot be found',
    missingBody: 'It may have been deleted.',
    pendingLabel: 'Waiting for the owner of this machine',
    kindWaiting: 'Ready to look at',
    footer: 'You can only read this one thread. You cannot post or act.',
    loadFailed: 'Could not load this thread.',
  },
});
