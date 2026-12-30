/**
 * 应用外壳的文案：找不到页面、命令面板入口。
 *
 * 相对路径 import 一律带扩展名。
 */
import { defineMessages } from '../lib/i18n/index.ts';

export const shellMessages = defineMessages({
  'zh-CN': {
    navLabel: '主导航',
    notFound: '页面不存在。',
    backHome: '回到收件箱',
  },
  en: {
    navLabel: 'Main navigation',
    notFound: 'Page not found.',
    backHome: 'Back to inbox',
  },
});
