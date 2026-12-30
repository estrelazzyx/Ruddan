/**
 * 路由表。页面组件都是默认导出；带参数的路由用 `:name`。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { ComponentType } from 'react';
import type { Transport, TransportMethodName } from '../lib/transport.ts';
import { matchPath, type RouteParams } from '../lib/router.ts';
import DispatchEntry from '../features/dispatch/Entry.tsx';
import InboxPage from '../features/inbox/InboxPage.tsx';
import WelcomePage from '../features/onboarding/Entry.tsx';
import { isHost } from '../features/onboarding/model.ts';
import ThreadPage from '../features/threads/detail/ThreadPage.tsx';
import ReviewPage from '../features/review/package/Entry.tsx';
import { PairingPage, ReviewQueuePage, SettingsPage, ThreadListPage, WorktreesPage } from './shell/ManagementPages.tsx';
import NotificationCenterPage from '../features/notifications/NotificationCenterPage.tsx';
import DiagnosticsPage from '../features/diagnostics/Entry.tsx';
import GuestLinkPage from '../features/guest/GuestLinkPage.tsx';

/** 真实模式下，这个页面要服务端接了哪个方法才拿得出东西（FR-OPS-04：界面不猜服务端有什么）。 */
type Requires = TransportMethodName;

export interface AppRoute {
  path: string;
  /** 这个页面依赖的契约方法：真实模式下服务端没接就不放进导航与命令面板。 */
  requires?: Requires;
  /** 两套语言的页面标题，用于导航、页签标题与命令面板。 */
  title: { 'zh-CN': string; en: string };
  page: ComponentType;
  /** 是否出现在主导航里。 */
  inNav: boolean;
}

export const ROUTES: readonly AppRoute[] = [
  { path: '/inbox', title: { 'zh-CN': '收件箱', en: 'Inbox' }, page: InboxPage, inNav: true },
  { path: '/welcome', title: { 'zh-CN': '首次使用向导', en: 'Getting started' }, page: WelcomePage, inNav: false, requires: 'onboarding.get' },
  { path: '/threads', title: { 'zh-CN': '全部对话', en: 'All chats' }, page: ThreadListPage, inNav: true },
  { path: '/threads/:threadId', title: { 'zh-CN': '对话', en: 'Chat' }, page: ThreadPage, inNav: false },
  { path: '/review', title: { 'zh-CN': '代码审查', en: 'Code review' }, page: ReviewQueuePage, inNav: true },
  { path: '/review/:threadId', title: { 'zh-CN': '审查变更', en: 'Review changes' }, page: ReviewPage, inNav: false },
  { path: '/worktrees', title: { 'zh-CN': '工作树', en: 'Worktrees' }, page: WorktreesPage, inNav: true, requires: 'git.worktrees' },
  { path: '/dispatch', title: { 'zh-CN': '跨环境派活', en: 'Send a task' }, page: DispatchEntry, inNav: false, requires: 'thread.send' },
  { path: '/notifications', title: { 'zh-CN': '通知记录', en: 'Notifications' }, page: NotificationCenterPage, inNav: true },
  { path: '/diagnostics', title: { 'zh-CN': '用量与诊断', en: 'Usage & diagnostics' }, page: DiagnosticsPage, inNav: true, requires: 'env.status' },
  { path: '/settings', title: { 'zh-CN': '设置', en: 'Settings' }, page: SettingsPage, inNav: true },
  { path: '/settings/notifications', title: { 'zh-CN': '通知设置', en: 'Notification settings' }, page: NotificationCenterPage, inNav: false },
  { path: '/settings/pairing', title: { 'zh-CN': '设备配对与共享', en: 'Pairing & sharing' }, page: PairingPage, inNav: false, requires: 'session.list' },
  { path: '/guest', title: { 'zh-CN': '访客链接', en: 'Guest link' }, page: GuestLinkPage, inNav: false },
];

/** 已有环境的默认首页（FR-INB-01）。 */
export const HOME_PATH = '/inbox';

/**
 * 这条路由现在能不能去：带参数的要先有具体对象，访客链接不是给人点出来的；
 * 依赖某个方法的页面，在真实模式下要等服务端公布了那个方法。
 */
export function routeAvailable(route: AppRoute, transport: Transport): boolean {
  if (route.path.includes(':') || route.path === '/guest') return false;
  if (route.path === '/welcome') return isHost(transport);
  if (transport.kind !== 'live') return true;
  return route.requires === undefined || transport.supports(route.requires);
}

export function resolveRoute(path: string): { route: AppRoute; params: RouteParams } | null {
  for (const route of ROUTES) {
    const params = matchPath(route.path, path);
    if (params) return { route, params };
  }
  return null;
}
