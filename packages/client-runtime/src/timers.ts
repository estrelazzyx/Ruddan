import type { TimerClearer, TimerSetter } from './types.ts';

/**
 * 默认的定时器实现。核心代码不 import node:*，Node 与浏览器都从全局拿到 setTimeout。
 * 句柄的类型两边不同（Node 是对象、浏览器是数字），所以对外一律当成不透明的东西传递。
 */
export const defaultSetTimer: TimerSetter = (callback, ms) => setTimeout(callback, ms);
export const defaultClearTimer: TimerClearer = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>);
