/**
 * 命令面板的文案（FR-OPS-03）。
 *
 * 相对路径 import 一律带扩展名。
 */
import { defineMessages } from '../../lib/i18n/index.ts';

export const paletteMessages = defineMessages({
  'zh-CN': {
    title: '命令面板',
    trigger: '搜索与命令',
    placeholder: '搜索页面、命令、线程或项目名…',
    search: '搜索页面、命令、线程或项目名',
    results: '匹配结果',
    empty: '没有匹配的结果。',
    help: '↑↓ 选择 · 回车执行 · Esc 关闭',
    helpEmpty: '↑↓ 选择 · Home / End 首尾 · 回车执行 · Esc 关闭',
    newThread: '新建线程',
    themeSystem: '外观：跟随系统',
    themeLight: '外观：浅色',
    themeDark: '外观：深色',
    colorBlindOn: '打开色弱友好的颜色',
    colorBlindOff: '关闭色弱友好的颜色',
    current: '当前',
  },
  en: {
    title: 'Command palette',
    trigger: 'Search & commands',
    placeholder: 'Search pages, commands, threads or project names…',
    search: 'Search pages, commands, threads or project names',
    results: 'Search results',
    empty: 'No matches found.',
    help: '↑↓ to choose · Enter to run · Esc to close',
    helpEmpty: '↑↓ to choose · Home / End for first or last · Enter to run · Esc to close',
    newThread: 'New thread',
    themeSystem: 'Appearance: follow system',
    themeLight: 'Appearance: light',
    themeDark: 'Appearance: dark',
    colorBlindOn: 'Turn on color-blind friendly colors',
    colorBlindOff: 'Turn off color-blind friendly colors',
    current: 'Current',
  },
});
