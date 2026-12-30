/**
 * 线程列表与新建线程的文案。
 *
 * 相对路径 import 一律带扩展名。
 */
import { defineMessages } from '../../../lib/i18n/index.ts';

export const listMessages = defineMessages({
  'zh-CN': {
    title: '全部对话',
    count: '共 {count} 个',
    newThread: '新对话',
    allEnvironments: '全部环境',
    allThreads: '全部',
    needsAction: '待处理',
    working: '进行中',
    clearFilters: '清除筛选',
    pinnedGroup: '已置顶',
    recentGroup: '最近',
    archivedGroup: '已归档',
    updatedAgo: '更新于 {time}',
    openInboxShort: '{count} 项待处理',
    emptyTitle: '还没有对话',
    emptyBody: '点击「新对话」，输入你想完成的任务。',
    emptyFilteredTitle: '没有符合条件的对话',
    emptyFilteredBody: '试试其他状态，或清除筛选查看全部对话。',
    loadFailed: '对话列表加载失败。',
    retry: '重试',
    archivedBadge: '已归档',
  },
  en: {
    title: 'All chats',
    count: '{count} total',
    newThread: 'New chat',
    allEnvironments: 'All environments',
    allThreads: 'All',
    needsAction: 'To do',
    working: 'Working',
    clearFilters: 'Clear filters',
    pinnedGroup: 'Pinned',
    recentGroup: 'Recent',
    archivedGroup: 'Archived',
    updatedAgo: 'updated {time}',
    openInboxShort: '{count} waiting',
    emptyTitle: 'No chats yet',
    emptyBody: 'Choose “New chat” and describe your task.',
    emptyFilteredTitle: 'No matching chats',
    emptyFilteredBody: 'Try a different status or clear the filters.',
    loadFailed: "Couldn't load chats.",
    retry: 'Try again',
    archivedBadge: 'Archived',
  },
});
